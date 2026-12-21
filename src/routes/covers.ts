import { createHash, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { verifySignedRequest } from '../lib/auth.js';
import { writeRateLimits } from '../lib/http.js';
import { dateTime, documentRoute, errorResponse } from '../lib/openapi.js';
import { detectMimeType, HEADER_BYTES } from '../lib/magic.js';

/** Cover photos are stored under `covers/<id>/0<ext>` and served from `/uploads/*`. */
const EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};
/** Stated maximum size for a cover photo. */
const MAX_FILE_SIZE = 5 * 1024 * 1024;
const IMMUTABLE = 'public, max-age=31536000, immutable';

interface StoredFile {
  name: string;
  type: string;
  size: number;
  url: string;
  sha256: string;
}

function publicUrl(base: string, value: string): string {
  if (!/^https?:\/\//i.test(value)) return `${base}/uploads/${value.replace(/^\/+/, '')}`;
  try {
    const key = new URL(value).pathname.match(/\/uploads\/(.+)$/)?.[1];
    return key ? `${base}/uploads/${key}` : value;
  } catch {
    return value;
  }
}

function toPublicFile(file: StoredFile, base: string) {
  const url = publicUrl(base, file.url);
  return {
    name: file.name,
    type: file.type,
    size: file.size,
    url,
    sha256: file.sha256,
  };
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks);
}

/**
 * `POST /covers` accepts one JPEG, PNG or WebP image (up to 5 MB), checks the real
 * bytes rather than trusting the declared content type, stores it under `covers/`
 * and returns its public URL. With REQUIRE_SIGNED_WRITES on, the request must carry
 * a valid wallet signature (`purpose: cover:upload`). Rejected uploads leave no file
 * behind.
 */
export async function coverRoutes(app: FastifyInstance) {
  app.post(
    '/covers',
    {
      config: { rateLimit: writeRateLimits.covers },
      ...documentRoute({
        tag: 'covers',
        summary: 'Upload a campaign cover photo',
        description:
          'One JPEG, PNG or WebP image up to 5 MB. The bytes are checked against the declared type and the image is stored under `covers/`. With REQUIRE_SIGNED_WRITES on, the request must carry a valid wallet signature.',
        response: {
          201: {
            type: 'object',
            properties: {
              id: { type: 'string', format: 'uuid' },
              url: { type: 'string' },
              file: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  type: { type: 'string' },
                  size: { type: 'integer' },
                  url: { type: 'string' },
                  sha256: { type: ['string', 'null'] },
                },
              },
            },
          },
          400: errorResponse('The image is missing or invalid'),
          401: errorResponse('A wallet signature is required while signed writes are on'),
          413: errorResponse('The image is larger than the stated 5 MB limit'),
        },
      }),
    },
    async (req, reply) => {
      if (app.config.REQUIRE_SIGNED_WRITES) {
        const identity = verifySignedRequest(req, reply, 'cover:upload');
        if (!identity) return reply;
      }

      const id = randomUUID();
      const written: string[] = [];
      let file: StoredFile | null = null;

      try {
        for await (const part of req.parts()) {
          if (part.type === 'field') {
            part.file.resume();
            return reply.code(400).send({
              error: 'invalid_field',
              message: 'Only an image file is accepted',
            });
          }

          const extension = EXTENSIONS[part.mimetype];
          if (!extension) {
            part.file.resume();
            return reply.code(400).send({
              error: 'invalid_file',
              message: 'Only JPEG, PNG or WebP images are accepted',
            });
          }

          const body = await readAll(part.file);
          if (body.length > MAX_FILE_SIZE) {
            return reply.code(413).send({
              error: 'file_too_large',
              message: `Image must be ${MAX_FILE_SIZE} bytes or smaller`,
            });
          }

          if (detectMimeType(body.subarray(0, HEADER_BYTES)) !== part.mimetype) {
            return reply.code(400).send({
              error: 'invalid_file',
              message: 'File contents do not match the declared type',
            });
          }

          const key = `covers/${id}/0${extension}`;
          await app.storage.put(key, body, part.mimetype);
          written.push(key);

          file = {
            name: part.filename ?? `cover${extension}`,
            type: part.mimetype,
            size: body.length,
            url: key,
            sha256: createHash('sha256').update(body).digest('hex'),
          };
        }

        if (!file) {
          return reply.code(400).send({
            error: 'invalid_file',
            message: 'No image file was provided',
          });
        }

        written.length = 0;
        const base = app.config.PUBLIC_BASE_URL;
        return reply.code(201).send({
          id,
          url: publicUrl(base, file.url),
          file: toPublicFile(file, base),
        });
      } finally {
        await Promise.all(written.map((key) => app.storage.delete(key).catch(() => {})));
      }
    },
  );
}
