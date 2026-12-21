import { createHash, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { verifySignedRequest } from '../lib/auth.js';
import { notFound, writeRateLimits } from '../lib/http.js';
import { dateTime, documentRoute, errorResponse, proofFile } from '../lib/openapi.js';
import { createThumbnail } from '../lib/images.js';
import { detectMimeType, HEADER_BYTES } from '../lib/magic.js';

/**
 * Allowed upload types and the file extension each is stored with. The extension comes from this
 * table, never from the uploaded filename: the static file server picks the response content type
 * from the extension, so a file named `x.html` sent as `image/png` would otherwise be served as
 * HTML from this origin.
 */
const EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
};
const MAX_FILES = 5;
const MAX_NAME_LENGTH = 100;
const IMMUTABLE = 'public, max-age=31536000, immutable';

/**
 * The original file name is shown to every visitor of the campaign page, so keep it short and drop
 * control characters and path separators. An empty result falls back to `file-<n><ext>`.
 */
function displayName(raw: string, position: number, extension: string): string {
  const cleaned = Array.from(raw.replace(/[\p{Cc}\\/]/gu, '').trim())
    .slice(0, MAX_NAME_LENGTH)
    .join('')
    .trim();
  return cleaned || `file-${position + 1}${extension}`;
}

/** The proof form sends three text fields. Anything beyond this is rejected (#272). */
const MAX_FORM_FIELDS = 10;

const fields = z.object({
  campaignId: z.coerce.bigint().nonnegative(),
  milestoneIndex: z.coerce.number().int().min(0),
  note: z.string().trim().min(10).max(2000),
});

/** Collects a whole upload. The multipart plugin already caps each file at 5 MB. */
async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks);
}

/**
 * Stored file entry. `url` and `thumbnailUrl` hold storage keys (`proofs/<id>/<n><ext>`), not full
 * URLs, so proof links keep working if the API moves to another domain. Older rows that stored
 * full URLs are handled on read.
 */
interface StoredFile {
  name: string;
  type: string;
  size: number;
  url: string;
  thumbnailUrl: string;
  /** SHA-256 of the original bytes, hex. Missing on rows written before hashes were recorded. */
  sha256?: string;
}

/** Turns a stored key, or a full URL from an older row, into a URL on the current base. */
function publicUrl(base: string, value: string): string {
  if (!value) return value;
  if (!/^https?:\/\//i.test(value)) return `${base}/uploads/${value.replace(/^\/+/, '')}`;
  try {
    const key = new URL(value).pathname.match(/\/uploads\/(.+)$/)?.[1];
    return key ? `${base}/uploads/${key}` : value;
  } catch {
    return value;
  }
}

function toPublicFile(file: Partial<StoredFile>, base: string) {
  const url = publicUrl(base, String(file.url ?? ''));
  return {
    name: String(file.name ?? ''),
    type: String(file.type ?? ''),
    size: Number(file.size ?? 0),
    url,
    thumbnailUrl: file.thumbnailUrl ? publicUrl(base, file.thumbnailUrl) : url,
    sha256: typeof file.sha256 === 'string' ? file.sha256 : null,
  };
}

/**
 * Verifiers upload evidence here before approving a milestone. The returned URI is passed to
 * `approve_milestone` and emitted on chain. Files go through the configured storage driver under
 * `proofs/<proof id>/<n><ext>`, the key the public `/uploads/*` route serves.
 *
 * With REQUIRE_SIGNED_WRITES on, the request must carry a wallet signature from the campaign's
 * verifier (see lib/auth.ts). It is off by default until the frontend signs uploads.
 */
export async function proofRoutes(app: FastifyInstance) {
  const proofUploadOptions = {
    config: { rateLimit: writeRateLimits.proofs },
    ...documentRoute({
      tag: 'proofs',
      summary: 'Upload the evidence for one milestone',
      description:
        'A multipart form with campaignId, milestoneIndex, note and up to five JPEG, PNG, WebP or PDF files. With REQUIRE_SIGNED_WRITES on, the request must be signed by the campaign verifier.',
      response: {
        201: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            uri: { type: 'string' },
            files: { type: 'array', items: proofFile },
          },
        },
        400: errorResponse('A field or file is missing or invalid'),
        403: errorResponse('Not signed by the campaign verifier, or signed for another campaign'),
        409: errorResponse('The milestone already has the maximum number of proofs'),
      },
    }),
  };

  app.post('/proofs', proofUploadOptions, async (req, reply) => {
    let signer: string | null = null;
    let signedCampaign: string | null = null;
    if (app.config.REQUIRE_SIGNED_WRITES) {
      // The campaign id is bound into the signed message, so a signature for one campaign cannot
      // be reused for another.
      const identity = await verifySignedRequest(req, reply, 'proof:upload', {
        requireCampaign: true,
      });
      if (!identity) return reply;
      signer = identity.address;
      signedCampaign = identity.campaignId ?? null;
    }

    const id = randomUUID();
    const raw: Record<string, string> = {};
    let fieldCount = 0;
    const files: StoredFile[] = [];
    // Keys written by this request. Whatever is still listed when it ends is removed.
    const written: string[] = [];

    try {
      for await (const part of req.parts()) {
        if (part.type === 'field') {
          const truncated = part as { fieldnameTruncated?: boolean; valueTruncated?: boolean };
          if (
            truncated.fieldnameTruncated ||
            truncated.valueTruncated ||
            fieldCount >= MAX_FORM_FIELDS
          ) {
            return reply.code(400).send({
              error: 'invalid_field',
              message: `Form may have up to ${MAX_FORM_FIELDS} fields, each within the size limit`,
            });
          }
          fieldCount += 1;
          raw[part.fieldname] = String(part.value);
          continue;
        }
        const extension = EXTENSIONS[part.mimetype];
        if (!extension || files.length >= MAX_FILES) {
          part.file.resume();
          return reply.code(400).send({
            error: 'invalid_file',
            message: `Up to ${MAX_FILES} JPEG, PNG, WebP or PDF files are allowed`,
          });
        }

        // The declared mimetype is untrusted. Check the real bytes before storing.
        const body = await readAll(part.file);
        if (detectMimeType(body.subarray(0, HEADER_BYTES)) !== part.mimetype) {
          return reply.code(400).send({
            error: 'invalid_file',
            message: 'File contents do not match the declared type',
          });
        }

        const position = files.length;
        const key = `proofs/${id}/${position}${extension}`;
        await app.storage.put(key, body, part.mimetype);
        written.push(key);

        // Best effort thumbnail for images. Without one, clients use the original.
        let thumbnailKey = key;
        if (part.mimetype.startsWith('image/')) {
          const thumb = await createThumbnail(body).catch(() => null);
          if (thumb) {
            thumbnailKey = `proofs/${id}/${position}.thumb.png`;
            await app.storage.put(thumbnailKey, thumb, 'image/png');
            written.push(thumbnailKey);
          }
        }

        files.push({
          name: displayName(part.filename, position, extension),
          type: part.mimetype,
          size: body.length,
          url: key,
          thumbnailUrl: thumbnailKey,
          // Recorded at upload so anyone can later check the stored bytes against it.
          sha256: createHash('sha256').update(body).digest('hex'),
        });
      }

      const f = fields.parse(raw);
      if (signedCampaign !== null && signedCampaign !== f.campaignId.toString()) {
        return reply
          .code(403)
          .send({ error: 'forbidden', message: 'The signature is for another campaign' });
      }
      const { rows } = await app.db.query<{ milestones: number; verifier: string }>(
        'SELECT cardinality(milestones) AS milestones, verifier FROM campaigns WHERE id = $1',
        [f.campaignId.toString()],
      );
      if (!rows[0] || f.milestoneIndex >= rows[0].milestones) {
        return reply.code(400).send({
          error: 'invalid_target',
          message: rows[0]
            ? `Campaign ${f.campaignId} has no milestone ${f.milestoneIndex}`
            : `Campaign ${f.campaignId} does not exist`,
        });
      }
      if (signer !== null && rows[0].verifier !== signer) {
        return reply
          .code(403)
          .send({ error: 'forbidden', message: 'Only the campaign verifier may upload proofs' });
      }

      // The count and the insert run as one statement, so concurrent uploads cannot overshoot the
      // limit by more than the requests already in flight. A rejected upload's files are removed
      // by the cleanup below, because `written` is only cleared after a successful insert.
      const limit = app.config.PROOFS_MAX_PER_MILESTONE;
      const inserted = await app.db.query(
        `INSERT INTO proofs (id, campaign_id, milestone_index, note, files)
         SELECT $1::uuid, $2::bigint, $3::integer, $4::text, $5::jsonb
         WHERE (SELECT count(*) FROM proofs
                WHERE campaign_id = $2::bigint AND milestone_index = $3::integer) < $6::integer
         RETURNING id`,
        [id, f.campaignId.toString(), f.milestoneIndex, f.note, JSON.stringify(files), limit],
      );
      if (!inserted.rowCount) {
        return reply.code(409).send({
          error: 'proof_limit_reached',
          message: `Milestone ${f.milestoneIndex} of campaign ${f.campaignId} already has ${limit} proofs`,
        });
      }
      written.length = 0;
      const base = app.config.PUBLIC_BASE_URL;
      return reply.code(201).send({
        id,
        uri: `${base}/proofs/${id}`,
        files: files.map((file) => toPublicFile(file, base)),
      });
    } finally {
      // Anything still listed here belongs to a rejected upload.
      await Promise.all(written.map((key) => app.storage.delete(key).catch(() => {})));
    }
  });

  const proofDocs = documentRoute({
    tag: 'proofs',
    summary: 'One proof, with its files',
    params: z.object({ id: z.uuid() }),
    response: {
      200: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          campaignId: { type: 'string' },
          milestoneIndex: { type: 'integer' },
          note: { type: 'string' },
          files: { type: 'array', items: proofFile },
          createdAt: dateTime,
        },
      },
      400: errorResponse('The id is not a UUID'),
      404: errorResponse('The proof does not exist'),
    },
  });

  app.get('/proofs/:id', proofDocs, async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { rows } = await app.db.query<{ files: Partial<StoredFile>[] | string }>(
      `SELECT id, campaign_id AS "campaignId", milestone_index AS "milestoneIndex", note, files,
              created_at AS "createdAt"
       FROM proofs WHERE id = $1`,
      [id],
    );
    const row = rows[0];
    if (!row) return notFound(reply, 'proof');
    const stored = typeof row.files === 'string' ? JSON.parse(row.files) : row.files;
    // A proof never changes once written, and its URI is on chain.
    reply.header('cache-control', IMMUTABLE);
    return {
      ...row,
      files: (Array.isArray(stored) ? stored : []).map((file: Partial<StoredFile>) =>
        toPublicFile(file, app.config.PUBLIC_BASE_URL),
      ),
    };
  });
}
