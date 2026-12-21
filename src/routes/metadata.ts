import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { verifySignedRequest } from '../lib/auth.js';
import { CATEGORIES } from '../lib/categories.js';
import { JSON_BODY_LIMIT, notFound, writeRateLimits } from '../lib/http.js';
import { dateTime, documentRoute, errorResponse, nullableString } from '../lib/openapi.js';

const body = z.strictObject({
  title: z.string().trim().min(5).max(120),
  summary: z.string().trim().min(10).max(280),
  description: z.string().trim().min(20).max(10_000),
  location: z.string().trim().min(2).max(120),
  organizer: z.string().trim().min(2).max(120).optional(),
  category: z.enum(CATEGORIES).optional(),
  imageUrl: z.url().optional(),
  alertId: z.string().trim().min(1).max(2000).optional(),
});

/**
 * Campaign metadata is written here first. The returned URI is then passed
 * to `create_campaign`, which ties the on chain campaign to this record.
 * Records are immutable so the URI on chain always means the same thing.
 */
export async function metadataRoutes(app: FastifyInstance) {
  /** The fixed category list, so the frontend can build its picker from one source. */
  app.get(
    '/categories',
    documentRoute({
      tag: 'metadata',
      summary: 'The fixed campaign categories',
      response: {
        200: {
          type: 'object',
          properties: { items: { type: 'array', items: { type: 'string', enum: CATEGORIES } } },
        },
      },
    }),
    async () => ({ items: CATEGORIES }),
  );

  app.post(
    '/metadata',
    {
      bodyLimit: JSON_BODY_LIMIT,
      config: { rateLimit: writeRateLimits.metadata },
      ...documentRoute({
        tag: 'metadata',
        summary: 'Store campaign metadata and get its URI',
        description:
          'Records are immutable, so the URI on chain always means the same thing. Pass the returned uri to create_campaign. With REQUIRE_SIGNED_WRITES on, the request must be signed by the creator.',
        body,
        response: {
          201: {
            type: 'object',
            properties: {
              id: { type: 'string', format: 'uuid' },
              uri: { type: 'string' },
            },
          },
          400: errorResponse('The metadata is invalid'),
          401: errorResponse('A wallet signature is required while signed writes are on'),
          429: errorResponse('Too many metadata records from this client'),
        },
      }),
    },
    async (req, reply) => {
      // #7: with REQUIRE_SIGNED_WRITES on, the creator must prove control of a Stellar address so
      // the endpoint cannot be used anonymously.
      if (app.config.REQUIRE_SIGNED_WRITES && !verifySignedRequest(req, reply, 'metadata:create')) {
        return reply;
      }
      const m = body.parse(req.body);
      if (m.alertId) {
        const alert = await app.db.query('SELECT 1 FROM gdacs_alerts WHERE id = $1', [m.alertId]);
        if (!alert.rows[0]) return notFound(reply, 'alert');
      }
      const id = randomUUID();
      await app.db.query(
        `INSERT INTO campaign_metadata
         (id, title, summary, description, location, organizer, category, image_url, alert_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          id,
          m.title,
          m.summary,
          m.description,
          m.location,
          m.organizer ?? null,
          m.category ?? null,
          m.imageUrl ?? null,
          m.alertId ?? null,
        ],
      );
      return reply.code(201).send({ id, uri: `${app.config.PUBLIC_BASE_URL}/metadata/${id}` });
    },
  );

  app.get('/metadata/:id', async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { rows } = await app.db.query(
      `SELECT id, title, summary, description, location, organizer, category, alert_id AS "alertId",
  app.get(
    '/metadata/:id',
    documentRoute({
      tag: 'metadata',
      summary: 'A stored campaign metadata record',
      params: z.object({ id: z.uuid() }),
      response: {
        200: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            title: { type: 'string' },
            summary: { type: 'string' },
            description: { type: 'string' },
            location: { type: 'string' },
            organizer: nullableString,
            category: nullableString,
            imageUrl: nullableString,
            createdAt: dateTime,
          },
        },
        400: errorResponse('The id is not a UUID'),
        404: errorResponse('The metadata record does not exist'),
      },
    }),
    async (req, reply) => {
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const { rows } = await app.db.query(
        `SELECT id, title, summary, description, location, organizer, category,
              image_url AS "imageUrl",
              created_at AS "createdAt"
       FROM campaign_metadata WHERE id = $1`,
        [id],
      );
      const row = rows[0];
      if (!row) return notFound(reply, 'metadata');
      reply.header('cache-control', 'public, max-age=31536000, immutable');
      return row;
    },
  );
}
