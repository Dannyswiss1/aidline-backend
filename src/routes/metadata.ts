import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { verifySignedRequest } from '../lib/auth.js';
import { CATEGORIES } from '../lib/categories.js';
import { JSON_BODY_LIMIT, notFound, writeRateLimits } from '../lib/http.js';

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
  app.get('/categories', async () => ({ items: CATEGORIES }));

  app.post(
    '/metadata',
    { bodyLimit: JSON_BODY_LIMIT, config: { rateLimit: writeRateLimits.metadata } },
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
              image_url AS "imageUrl",
              created_at AS "createdAt"
       FROM campaign_metadata WHERE id = $1`,
      [id],
    );
    const row = rows[0];
    if (!row) return notFound(reply, 'metadata');
    reply.header('cache-control', 'public, max-age=31536000, immutable');
    return row;
  });
}
