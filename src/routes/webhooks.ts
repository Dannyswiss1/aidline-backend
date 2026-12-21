import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { verifySignedRequest } from '../lib/auth.js';
import { notFound, writeRateLimits } from '../lib/http.js';
import { dateTime, errorResponse } from '../lib/openapi.js';
import { WEBHOOK_EVENT_TYPES } from '../webhooks/deliveries.js';

/** Rejects URLs that would let a subscriber point a webhook at internal services. */
function isPrivateHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80'))
    return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}
import { dateTime, errorResponse, jsonSchema, nullableString } from '../lib/openapi.js';
import { isPrivateHostname } from '../lib/private-network.js';

const campaignParam = z.object({ campaignId: z.coerce.bigint().nonnegative() });
const webhookIdParam = z.object({ id: z.uuid() });

/** Campaign-scoped webhook subscriptions for selected campaign events. */
export async function webhookRoutes(app: FastifyInstance) {
  const webhookUrl = z.url().refine((value) => {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
    if (url.username || url.password) return false;
    return app.config.WEBHOOK_ALLOW_PRIVATE_URLS || !isPrivateHostname(url.hostname);
  }, 'must be an http(s) URL without embedded credentials or a private host');

  app.post(
    '/campaigns/:campaignId/webhooks',
    {
      config: { rateLimit: writeRateLimits.webhooks },
      schema: {
        tags: ['webhooks'],
        summary: "Subscribe a URL to selected events for a campaign",
        params: jsonSchema(campaignParam),
        summary: "Subscribe a URL to a campaign's milestone releases",
        description:
          'The URL receives a POST for each selected event on this campaign. If eventTypes is omitted, it receives milestone releases only. Each address may subscribe once per campaign. Requires a wallet signature from the campaign creator (purpose webhooks:subscribe, bound to the campaign id).',
        body: {
          type: 'object',
          required: ['url'],
          properties: {
            url: {
              type: 'string',
              format: 'uri',
              description: 'http(s) URL without credentials or a private host',
            },
            eventTypes: {
              type: 'array',
              minItems: 1,
              uniqueItems: true,
              items: { type: 'string', enum: WEBHOOK_EVENT_TYPES },
              description:
                'Events to receive. Defaults to milestone_released for existing-client compatibility.',
            },
          },
          example: {
            url: 'https://hooks.example.org/aidline/milestones',
            eventTypes: ['donation', 'milestone_released', 'cancellation', 'refund'],
          },
        },
        response: {
          201: {
            type: 'object',
            properties: {
              id: { type: 'string', format: 'uuid' },
              campaignId: { type: 'string' },
              url: { type: 'string' },
              createdAt: dateTime,
              eventTypes: { type: 'array', items: { type: 'string', enum: WEBHOOK_EVENT_TYPES } },
            },
          },
          400: errorResponse('The URL is missing, malformed or not allowed'),
          401: errorResponse('A valid wallet signature bound to this campaign is required'),
          403: errorResponse('Only the campaign creator may subscribe a URL to this campaign'),
          404: errorResponse('The campaign does not exist'),
          409: errorResponse('This campaign already has a subscription for that URL'),
          422: errorResponse('The campaign already has the maximum number of subscriptions'),
        },
      },
    },
    async (req, reply) => {
      const { campaignId } = campaignParam.parse(req.params);
      const id = campaignId.toString();

      // #251: a subscription makes the platform POST to a third-party URL, so only
      // the campaign creator may add one. Verify the signature before any DB work.
      const identity = verifySignedRequest(req, reply, 'webhooks:subscribe', {
        requireCampaign: true,
      });
      if (!identity) return reply;
      if (identity.campaignId !== id) {
        return reply.code(403).send({
          error: 'forbidden',
          message: 'The signature campaign id does not match the requested campaign',
        });
      }

      const { url, eventTypes } = z
        .object({
          url: webhookUrl,
          eventTypes: z
            .array(z.enum(WEBHOOK_EVENT_TYPES))
            .min(1)
            .max(WEBHOOK_EVENT_TYPES.length)
            .refine((types) => new Set(types).size === types.length, 'must not contain duplicates')
            .optional(),
        })
        .parse(req.body);
      const selectedEventTypes = eventTypes ?? ['milestone_released'];
      const campaign = await app.db.query<{ creator: string }>(
        'SELECT creator FROM campaigns WHERE id = $1',
        [id],
      );
      if (!campaign.rowCount) return notFound(reply, 'campaign');
      if (campaign.rows[0]!.creator !== identity.address) {
        return reply.code(403).send({
          error: 'forbidden',
          message: 'Only the campaign creator may subscribe a URL to this campaign',
        });
      }

      const count = await app.db.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM webhook_subscriptions WHERE campaign_id = $1',
        [id],
      );
      if (count.rows[0]!.n >= app.config.WEBHOOK_MAX_PER_CAMPAIGN) {
        return reply.code(422).send({
          error: 'subscription_limit_reached',
          message: `A campaign can have at most ${app.config.WEBHOOK_MAX_PER_CAMPAIGN} webhook subscriptions`,
        });
      }

      const { rows } = await app.db.query(
        `INSERT INTO webhook_subscriptions (id, campaign_id, url, event_types)
         VALUES (gen_random_uuid(), $1, $2, $3)
         ON CONFLICT (campaign_id, url) DO NOTHING
         RETURNING id, campaign_id AS "campaignId", url, created_at AS "createdAt",
                   event_types AS "eventTypes"`,
        [id, url, selectedEventTypes],
      );
      if (!rows[0]) {
        return reply.code(409).send({
          error: 'already_subscribed',
          message: 'This campaign already has a subscription for that URL',
        });
      }
      return reply.code(201).send(rows[0]);
    },
  );

  app.get(
    '/campaigns/:campaignId/webhooks',
    {
      schema: {
        tags: ['webhooks'],
        params: jsonSchema(campaignParam),
        summary: "List a campaign's webhook subscriptions (creator only)",
        description:
          'Returns subscriptions without their URLs. Requires a wallet signature from the campaign creator bound to this campaign id.',
        response: {
          200: {
            type: 'object',
            properties: {
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string', format: 'uuid' },
                    campaignId: { type: 'string' },
                    createdAt: dateTime,
                    eventTypes: {
                      type: 'array',
                      items: { type: 'string', enum: WEBHOOK_EVENT_TYPES },
                    },
                  },
                },
              },
            },
          },
          401: errorResponse('A valid wallet signature bound to this campaign is required'),
          403: errorResponse('Only the campaign creator may list its webhook subscriptions'),
          404: errorResponse('The campaign does not exist'),
        },
      },
    },
    async (req, reply) => {
      const { campaignId } = campaignParam.parse(req.params);
      const id = campaignId.toString();

      // Verify the signature before hitting the DB for the creator address, so an
      // unsigned request is rejected cheaply before any query runs.
      const identity = verifySignedRequest(req, reply, 'webhooks:list', {
        requireCampaign: true,
      });
      if (!identity) return reply;

      // The campaign id in the signed message must match the URL parameter.
      if (identity.campaignId !== id) {
        return reply.code(403).send({
          error: 'forbidden',
          message: 'The signature campaign id does not match the requested campaign',
        });
      }

      const campaign = await app.db.query<{ creator: string }>(
        'SELECT creator FROM campaigns WHERE id = $1',
        [id],
      );
      if (!campaign.rowCount) return notFound(reply, 'campaign');

      if (campaign.rows[0]!.creator !== identity.address) {
        return reply.code(403).send({
          error: 'forbidden',
          message: 'Only the campaign creator may list its webhook subscriptions',
        });
      }

      const { rows } = await app.db.query(
        `SELECT id, campaign_id AS "campaignId", event_types AS "eventTypes",
                created_at AS "createdAt"
           FROM webhook_subscriptions WHERE campaign_id = $1 ORDER BY created_at, id`,
        [id],
      );
      return { items: rows };
    },
  );

  app.delete(
    '/webhooks/:id',
    {
      config: { rateLimit: writeRateLimits.webhooks },
      schema: {
        tags: ['webhooks'],
        params: jsonSchema(webhookIdParam),
        summary: 'Delete a webhook subscription (campaign creator or admin only)',
        description:
          'Requires a wallet signature bound to the subscription campaign id (x-stellar-campaign). Allowed for the campaign creator and the configured admin wallet.',
        response: {
          204: { type: 'null', description: 'The subscription was deleted' },
          400: errorResponse('The id is not a UUID'),
          401: errorResponse('A valid wallet signature bound to the campaign is required'),
          403: errorResponse('Only the campaign creator or the admin may delete this subscription'),
          404: errorResponse('The subscription does not exist'),
        },
      },
    },
    async (req, reply) => {
      const { id } = z.object({ id: z.uuid() }).parse(req.params);

      // Verify the signature first so unsigned or anonymous callers learn nothing (#250).
      const identity = verifySignedRequest(req, reply, 'webhooks:delete', {
        requireCampaign: true,
      });
      if (!identity) return reply;

      const sub = await app.db.query<{ campaignId: string; creator: string }>(
        `SELECT s.campaign_id AS "campaignId", c.creator
         FROM webhook_subscriptions s
         JOIN campaigns c ON c.id = s.campaign_id
         WHERE s.id = $1`,
        [id],
      );
      if (!sub.rowCount) return notFound(reply, 'webhook subscription');

      const { campaignId, creator } = sub.rows[0]!;
      if (identity.campaignId !== campaignId) {
        return reply.code(403).send({
          error: 'forbidden',
          message: 'The signature campaign id does not match the subscription campaign',
        });
      }

      const adminWallet = app.config.ADMIN_WALLET_ADDRESS;
      const isAdmin = adminWallet !== '' && identity.address === adminWallet;
      if (identity.address !== creator && !isAdmin) {
        return reply.code(403).send({
          error: 'forbidden',
          message: 'Only the campaign creator or the admin may delete this subscription',
        });
      }

      const { rowCount } = await app.db.query('DELETE FROM webhook_subscriptions WHERE id = $1', [
        id,
      ]);
      if (!rowCount) return notFound(reply, 'webhook subscription');
      return reply.code(204).send();
    },
  );

  app.get(
    '/webhooks/:id/deliveries',
    {
      schema: {
        tags: ['webhooks'],
        summary: 'List delivery attempts for a webhook subscription (creator only)',
        description:
          'Requires a wallet signature from the campaign creator. Use the campaign id of the subscription as x-stellar-campaign.',
        params: jsonSchema(webhookIdParam),
        response: {
          200: {
            type: 'object',
            properties: {
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string', format: 'uuid' },
                    status: { type: 'string', enum: ['pending', 'delivered', 'failed'] },
                    attempts: { type: 'integer' },
                    payload: { type: 'object', additionalProperties: true },
                    lastError: nullableString,
                    nextAttemptAt: dateTime,
                    createdAt: dateTime,
                  },
                },
              },
            },
          },
          401: errorResponse('A valid wallet signature bound to the campaign is required'),
          403: errorResponse('Only the campaign creator may read delivery history'),
          404: errorResponse('The subscription does not exist'),
        },
      },
    },
    async (req, reply) => {
      const { id } = z.object({ id: z.uuid() }).parse(req.params);

      // Verify the signature first so unsigned requests are rejected before any DB work.
      const identity = verifySignedRequest(req, reply, 'webhooks:list', {
        requireCampaign: true,
      });
      if (!identity) return reply;

      // Look up the subscription and its campaign's creator in one query.
      const sub = await app.db.query<{ campaignId: string; creator: string }>(
        `SELECT s.campaign_id AS "campaignId", c.creator
         FROM webhook_subscriptions s
         JOIN campaigns c ON c.id = s.campaign_id
         WHERE s.id = $1`,
        [id],
      );
      if (!sub.rowCount) return notFound(reply, 'webhook subscription');

      const { campaignId, creator } = sub.rows[0]!;

      // The campaign id in the signed message must match the subscription's campaign.
      if (identity.campaignId !== campaignId) {
        return reply.code(403).send({
          error: 'forbidden',
          message: 'The signature campaign id does not match the subscription campaign',
        });
      }

      if (identity.address !== creator) {
        return reply.code(403).send({
          error: 'forbidden',
          message: 'Only the campaign creator may read delivery history',
        });
      }

      const { rows } = await app.db.query(
        `SELECT id, status, attempts, payload, last_error AS "lastError",
                next_attempt_at AS "nextAttemptAt", created_at AS "createdAt"
         FROM webhook_deliveries
         WHERE subscription_id = $1
         ORDER BY created_at DESC`,
        [id],
      );
      return { items: rows };
    },
  );
}
