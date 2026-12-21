import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { pagination } from '../lib/http.js';
import { dateTime, documentRoute, errorResponse, nullableString } from '../lib/openapi.js';

const query = pagination.extend({
  severity: z.enum(['orange', 'red']).optional(),
});

const alert = {
  type: 'object',
  properties: {
    id: { type: 'string', description: "The feed's stable GDACS guid" },
    eventType: { type: 'string' },
    severity: { type: 'string', enum: ['orange', 'red'] },
    title: { type: 'string' },
    location: nullableString,
    country: nullableString,
    url: nullableString,
    publishedAt: { type: ['string', 'null'], format: 'date-time' },
    fetchedAt: dateTime,
  },
} as const;

/** Recent disaster alerts from GDACS, newest first. */
export async function alertRoutes(app: FastifyInstance) {
  app.get(
    '/alerts',
    documentRoute({
      tag: 'alerts',
      summary: 'Recent GDACS disaster alerts, newest first',
      querystring: query,
      response: {
        200: { type: 'object', properties: { items: { type: 'array', items: alert } } },
        400: errorResponse('A query value is invalid'),
      },
    }),
    async (req) => {
      const q = query.parse(req.query);
      const { rows } = await app.db.query(
        `SELECT id, event_type AS "eventType", severity, title, location, country, url,
                published_at AS "publishedAt", fetched_at AS "fetchedAt"
         FROM gdacs_alerts
         WHERE ($1::text IS NULL OR severity = $1)
         ORDER BY published_at DESC NULLS LAST, fetched_at DESC
         LIMIT $2 OFFSET $3`,
        [q.severity ?? null, q.limit, q.offset],
      );
      return { items: rows };
    },
  );
}
