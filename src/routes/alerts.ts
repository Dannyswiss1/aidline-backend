import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { pagination } from '../lib/http.js';
import { dateTime, documentRoute, errorResponse, nullableString } from '../lib/openapi.js';

const query = pagination.extend({
  severity: z.enum(['orange', 'red']).optional(),
  country: z.string().trim().min(1).max(200).optional(),
  eventType: z.string().trim().min(1).max(100).optional(),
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
    {
      schema: {
        tags: ['alerts'],
        summary: 'Recent GDACS alerts, optionally filtered by country and event type',
        querystring: {
          type: 'object',
          properties: {
            severity: { type: 'string', enum: ['orange', 'red'] },
            country: { type: 'string' },
            eventType: { type: 'string' },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
            offset: { type: 'integer', minimum: 0, default: 0 },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    eventType: { type: 'string' },
                    severity: { type: 'string', enum: ['orange', 'red'] },
                    title: { type: 'string' },
                    location: { type: ['string', 'null'] },
                    country: { type: ['string', 'null'] },
                    url: { type: ['string', 'null'] },
                    publishedAt: { type: ['string', 'null'], format: 'date-time' },
                    fetchedAt: { type: 'string', format: 'date-time' },
                    campaignIds: { type: 'array', items: { type: 'string' } },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (req) => {
      const q = query.parse(req.query);
      const { rows } = await app.db.query(
        `SELECT a.id, a.event_type AS "eventType", a.severity, a.title, a.location, a.country, a.url,
                a.published_at AS "publishedAt", a.fetched_at AS "fetchedAt",
                COALESCE(linked.campaign_ids, ARRAY[]::TEXT[]) AS "campaignIds"
         FROM gdacs_alerts a
         LEFT JOIN LATERAL (
           SELECT array_agg(c.id::text ORDER BY c.id) AS campaign_ids
           FROM campaign_metadata m
           JOIN campaigns c ON c.metadata_id = m.id
           WHERE m.alert_id = a.id
         ) linked ON TRUE
         WHERE ($1::text IS NULL OR a.severity = $1)
           AND ($2::text IS NULL OR LOWER(a.country) = LOWER($2))
           AND ($3::text IS NULL OR a.event_type = $3)
         ORDER BY a.published_at DESC NULLS LAST, a.fetched_at DESC
         LIMIT $4 OFFSET $5`,
        [q.severity ?? null, q.country ?? null, q.eventType ?? null, q.limit, q.offset],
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
