import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { verifySignedRequest } from '../lib/auth.js';
import { JSON_BODY_LIMIT, pagination, stellarAddress, writeRateLimits } from '../lib/http.js';
import {
  amount,
  dateTime,
  documentRoute,
  errorResponse,
  nullableDateTime,
  nullableString,
  pagination as paginationProps,
} from '../lib/openapi.js';
import type { VerifierStatsReader } from '../stellar/contract.js';

/** How long one `verifier_stats` read is reused. Short, because approvals land on chain. */
export const CONTRACT_STATS_TTL_MS = 30_000;
/** A slow RPC must not hold up the profile; past this the statistics are left out. */
export const CONTRACT_STATS_TIMEOUT_MS = 3_000;
/** Bounds memory: every address is a valid path, so keys come from clients. */
const CONTRACT_STATS_MAX_ENTRIES = 1_000;

/** `verifier_stats` as the API returns it. The slashed total is an amount, so a string. */
export interface ContractStats {
  campaignsAssigned: number;
  milestonesApproved: number;
  campaignsCompleted: number;
  campaignsCancelled: number;
  totalSlashed: string;
}

/**
 * #289: reads a verifier's statistics from the contract and keeps each result for a short
 * time. A failed or slow read resolves to null, so the caller can leave the field out; the
 * null is cached too, so an RPC outage costs one slow read per address per TTL rather than
 * one per request. Concurrent requests for the same address share one read.
 */
export function contractStatsCache(
  reader: VerifierStatsReader,
  onError: (err: unknown, address: string) => void,
  { ttlMs = CONTRACT_STATS_TTL_MS, timeoutMs = CONTRACT_STATS_TIMEOUT_MS } = {},
) {
  const entries = new Map<string, { value: Promise<ContractStats | null>; expiresAt: number }>();

  async function read(address: string): Promise<ContractStats | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const stats = await Promise.race([
        reader.getVerifierStats(address),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`verifier_stats timed out after ${timeoutMs}ms`)),
            timeoutMs,
          );
        }),
      ]);
      return { ...stats, totalSlashed: stats.totalSlashed.toString() };
    } catch (err) {
      onError(err, address);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return (address: string): Promise<ContractStats | null> => {
    const now = Date.now();
    const hit = entries.get(address);
    if (hit && now < hit.expiresAt) return hit.value;
    entries.delete(address);
    if (entries.size >= CONTRACT_STATS_MAX_ENTRIES) {
      // Maps iterate in insertion order, so the first key is the oldest entry.
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
    const value = read(address);
    entries.set(address, { value, expiresAt: now + ttlMs });
    return value;
  };
}

const application = z.strictObject({
  address: stellarAddress,
  orgName: z.string().trim().min(2).max(120),
  website: z.url().optional(),
  country: z.string().trim().min(2).max(60),
  description: z.string().trim().min(20).max(2000),
});

const verifierSummary = {
  type: 'object',
  properties: {
    address: { type: 'string' },
    orgName: nullableString,
    website: nullableString,
    country: nullableString,
    description: nullableString,
    bondAmount: amount,
    everSlashed: { type: 'boolean' },
    deregisteredAt: nullableDateTime,
  },
} as const;

/**
 * Verifier profiles live here, but whether a verifier is active is decided
 * on chain by the admin. The indexer keeps `active` in sync.
 */
export async function verifierRoutes(app: FastifyInstance) {
  const contractStats = app.verifierStats
    ? contractStatsCache(app.verifierStats, (err, address) =>
        app.log.warn({ err, address }, 'verifier_stats read failed, omitting contract stats'),
      )
    : null;

  app.get(
    '/verifiers',
    {
      schema: {
        tags: ['verifiers'],
        summary: 'List active verifiers',
        querystring: {
          type: 'object',
          properties: {
            country: {
              type: 'string',
              description: 'Only verifiers in this country. Matching ignores case.',
            },
            ...paginationProps,
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              items: { type: 'array', items: verifierSummary },
              total: { type: 'integer', description: 'Total matching verifiers, ignoring paging' },
            },
          },
        },
      },
    },
    async (req) => {
      // #286: this list is unbounded (it grows with every active verifier), so it is
      // paginated the same way as every other list route in this API (limit/offset,
      // see lib/http.ts `pagination`), rather than always returning every row.
      const { country, limit, offset } = z
        .object({
          country: z
            .string()
            .trim()
            .optional()
            .transform((v) => v || undefined),
        })
        .extend(pagination.shape)
        .parse(req.query);
      const { rows } = await app.db.query(
        `SELECT address, org_name AS "orgName", website, country, description, bond_amount AS "bondAmount", ever_slashed AS "everSlashed", deregistered_at AS "deregisteredAt",
                count(*) OVER()::int AS total
         FROM verifiers
         WHERE active AND ($1::text IS NULL OR lower(country) = lower($1))
         ORDER BY org_name NULLS LAST, address
         LIMIT $2 OFFSET $3`,
        [country ?? null, limit, offset],
      );
      const total = rows[0]?.total ?? 0;
      return { items: rows.map(({ total: _t, ...r }) => r), total };
    },
  );

  /**
   * #21: the admin review queue. Applications stay here until the admin calls
   * `add_verifier` on chain, at which point the indexer flips `active` and the
   * row leaves this list. Access is limited to the configured admin wallet.
   */
  const verifierApplication = {
    type: 'object',
    properties: {
      address: { type: 'string' },
      orgName: { type: 'string' },
      website: nullableString,
      country: { type: 'string' },
      description: { type: 'string' },
      appliedAt: dateTime,
    },
  } as const;
  const applicationsDocs = documentRoute({
    tag: 'verifiers',
    summary: 'The admin review queue of verifier applications',
    description:
      'Applications waiting for the admin to add the verifier on chain, oldest first. Only the configured admin wallet can read it, so the request must be signed by that wallet.',
    querystring: pagination,
    response: {
      200: {
        type: 'object',
        properties: {
          items: { type: 'array', items: verifierApplication },
          total: { type: 'integer' },
        },
      },
      401: errorResponse('A valid signature from the admin wallet is required'),
      403: errorResponse('The admin wallet is not configured, or the signer is not the admin'),
    },
  });

  app.get('/verifiers/applications', applicationsDocs, async (req, reply) => {
    if (!app.config.ADMIN_WALLET_ADDRESS) {
      return reply
        .code(403)
        .send({ error: 'forbidden', message: 'Admin wallet is not configured' });
    }
    const identity = await verifySignedRequest(req, reply, 'admin:verifier-applications', {
      expectedAddress: app.config.ADMIN_WALLET_ADDRESS,
    });
    if (!identity) return reply;

    const { limit, offset } = pagination.parse(req.query);
    const where = 'active = false AND applied_at IS NOT NULL';
    const [{ rows }, { rows: totals }] = await Promise.all([
      app.db.query(
        `SELECT address, org_name AS "orgName", website, country, description,
                applied_at AS "appliedAt"
         FROM verifiers WHERE ${where}
         ORDER BY applied_at ASC, address
         LIMIT $1 OFFSET $2`,
        [limit, offset],
      ),
      app.db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM verifiers WHERE ${where}`,
      ),
    ]);
    return { items: rows, total: totals[0]?.count ?? 0 };
  });

  const profileDocs = documentRoute({
    tag: 'verifiers',
    summary: 'A verifier profile, with the contract track record when it can be read',
    params: z.object({ address: stellarAddress }),
    response: {
      200: {
        type: 'object',
        properties: {
          address: { type: 'string' },
          active: { type: 'boolean' },
          orgName: nullableString,
          website: nullableString,
          country: nullableString,
          description: nullableString,
          appliedAt: nullableDateTime,
          bondAmount: amount,
          everSlashed: { type: 'boolean' },
          deregisteredAt: nullableDateTime,
          contractStats: {
            type: 'object',
            description: "The contract's own counts. Left out when the contract cannot be read.",
            properties: {
              campaignsAssigned: { type: 'integer' },
              milestonesApproved: { type: 'integer' },
              campaignsCompleted: { type: 'integer' },
              campaignsCancelled: { type: 'integer' },
              totalSlashed: amount,
            },
          },
        },
      },
      400: errorResponse('The address is not a Stellar account'),
    },
  });

  app.get('/verifiers/:address', profileDocs, async (req) => {
    const { address } = z.object({ address: stellarAddress }).parse(req.params);
    const [{ rows }, stats] = await Promise.all([
      app.db.query(
        `SELECT address, active, org_name AS "orgName", website, country, description,
                applied_at AS "appliedAt", bond_amount AS "bondAmount", ever_slashed AS "everSlashed", deregistered_at AS "deregisteredAt"
         FROM verifiers WHERE address = $1`,
        [address],
      ),
      contractStats ? contractStats(address) : null,
    ]);
    const profile = rows[0] ?? { address, active: false, orgName: null };
    // #289: the contract's own counts, which do not drift after gap recovery. Left out
    // when no contract is configured or the read failed, so the profile still loads.
    return stats ? { ...profile, contractStats: stats } : profile;
  });

  app.post(
    '/verifiers/applications',
    {
      bodyLimit: JSON_BODY_LIMIT,
      config: { rateLimit: writeRateLimits.verifierApplications },
      schema: {
        tags: ['verifiers'],
        summary: 'Apply to become a verifier',
        description:
          'Stores or updates an application for admin review. The verifier only becomes active when the admin adds it on chain. Resubmitting the same address replaces the stored profile.',
        body: {
          type: 'object',
          required: ['address', 'orgName', 'country', 'description'],
          properties: {
            address: {
              type: 'string',
              pattern: '^G[A-Z2-7]{55}$',
              description: 'Stellar account address',
            },
            orgName: { type: 'string', minLength: 2, maxLength: 120 },
            website: { type: 'string', format: 'uri' },
            country: { type: 'string', minLength: 2, maxLength: 60 },
            description: { type: 'string', minLength: 20, maxLength: 2000 },
          },
          example: {
            address: 'GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI',
            orgName: 'Red Relief Network',
            website: 'https://redrelief.example.org',
            country: 'Nigeria',
            description: 'Field verification partner for flood response in Kogi state.',
          },
        },
        response: {
          201: {
            type: 'object',
            properties: {
              address: { type: 'string' },
              status: { type: 'string', enum: ['pending_review'] },
            },
          },
          400: errorResponse('The application is invalid'),
          429: errorResponse('Too many applications from this client'),
        },
      },
    },
    async (req, reply) => {
      const a = application.parse(req.body);
      await app.db.query(
        `INSERT INTO verifiers (address, org_name, website, country, description, applied_at)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (address) DO UPDATE SET
           org_name = EXCLUDED.org_name, website = EXCLUDED.website, country = EXCLUDED.country,
           description = EXCLUDED.description, applied_at = now(), updated_at = now()`,
        [a.address, a.orgName, a.website ?? null, a.country, a.description],
      );
      return reply.code(201).send({ address: a.address, status: 'pending_review' });
    },
  );

  // #12: list campaigns a verifier oversees, with milestone counts so their track record
  // is visible without a second request to each campaign.
  const verifierCampaigns = documentRoute({
    tag: 'verifiers',
    summary: 'Campaigns a verifier oversees, with milestone counts',
    params: z.object({ address: stellarAddress }),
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
                kind: { type: 'string', enum: ['emergency', 'climate'] },
                status: { type: 'string', enum: ['active', 'completed', 'cancelled', 'expired'] },
                creator: { type: 'string' },
                goal: amount,
                raised: amount,
                released: amount,
                deadline: dateTime,
                createdAt: dateTime,
                milestoneCount: { type: 'integer' },
                milestonesReleased: { type: 'integer' },
                title: nullableString,
                location: nullableString,
                organizer: nullableString,
              },
            },
          },
        },
      },
      400: errorResponse('The address is not a Stellar account'),
    },
  });

  app.get('/verifiers/:address/campaigns', verifierCampaigns, async (req) => {
    const { address } = z.object({ address: stellarAddress }).parse(req.params);
    const { rows } = await app.db.query(
      `SELECT c.id, c.kind,
              CASE WHEN c.status = 'active' AND c.deadline < now() THEN 'expired' ELSE c.status END AS status,
              c.creator, c.goal, c.raised, c.released, c.deadline, c.created_at AS "createdAt",
              coalesce(array_length(c.milestones, 1), 0) AS "milestoneCount",
              c.milestones_released AS "milestonesReleased",
              m.title, m.location, m.organizer
       FROM campaigns c
       LEFT JOIN campaign_metadata m ON m.id = c.metadata_id
       WHERE c.verifier = $1
       ORDER BY c.created_at DESC`,
      [address],
    );
    return { items: rows };
  });
}
