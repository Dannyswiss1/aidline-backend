import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { csvDocument, csvRow } from '../lib/csv.js';
import { notFound, pagination } from '../lib/http.js';
import {
  amount,
  dateTime,
  documentRoute,
  errorResponse,
  nullableDateTime,
  nullableString,
  proofFile,
} from '../lib/openapi.js';
import { PROOF_USED_BY_RELEASE } from '../lib/proof-usage.js';

function toRelativePath(value: string): string | null {
  if (!value) return null;
  if (!/^https?:\/\//i.test(value)) return value.replace(/^\/+/, '');
  try {
    const url = new URL(value);
    const match = url.pathname.match(/\/uploads\/(.+)$/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function normalizeProofFiles<T>(proof: T, base: string): T {
  if (!proof || typeof proof !== 'object') return proof;
  const p = proof as Record<string, unknown>;
  const files = p.files;
  if (!Array.isArray(files)) return proof;
  return {
    ...p,
    files: files.map((file) => {
      if (!file || typeof file !== 'object') return file;
      const f = file as Record<string, unknown>;
      const url = typeof f.url === 'string' ? f.url : '';
      const thumb = typeof f.thumbnailUrl === 'string' ? f.thumbnailUrl : '';
      const key = toRelativePath(url);
      const thumbKey = toRelativePath(thumb);
      return {
        ...f,
        ...(key ? { url: `${base}/uploads/${key}` } : {}),
        ...(thumbKey ? { thumbnailUrl: `${base}/uploads/${thumbKey}` } : {}),
      };
    }),
  } as T;
}

const campaignIdParam = z.object({
  id: z.string().regex(/^\d+$/, 'campaign id must be a non-negative integer').transform(BigInt),
});

const SORT_MAP = {
  newest: 'c.created_at DESC',
  ending_soon: 'c.deadline ASC',
  most_funded: 'c.raised DESC',
} as const;

const listQuery = pagination.extend({
  kind: z.enum(['emergency', 'climate']).optional(),
  status: z.enum(['active', 'completed', 'cancelled', 'expired']).optional(),
  creator: z.string().optional(),
  verifier: z.string().optional(),
  // #2: full-text search across title, summary, location and organizer
  // A blank search is treated as no search.
  q: z
    .string()
    .trim()
    .optional()
    .transform((v) => v || undefined),
  // #9: sort order
  sort: z.enum(['newest', 'ending_soon', 'most_funded']).default('newest'),
  // #290: `true` keeps campaigns with an active sponsor pool, `false` keeps the rest.
  matching: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
});

/**
 * #290: a campaign has an active sponsor pool when some sponsor's deposit has not been
 * returned and still has money left to match. The contract allows one pool per sponsor
 * per campaign, marks it `Returned` when the unused balance goes back, and stops
 * matching once `remaining` reaches zero, so this mirrors its `SponsorPoolStatus::Active`
 * plus a non-zero balance from the indexed events.
 */
const ACTIVE_POOL_SQL = `EXISTS (
  SELECT 1 FROM sponsor_pool_deposits d
  WHERE d.campaign_id = c.id
    AND NOT EXISTS (
      SELECT 1 FROM sponsor_pool_returns r
      WHERE r.campaign_id = d.campaign_id AND r.sponsor = d.sponsor
    )
    AND d.amount > COALESCE((
      SELECT sum(mt.matched_amount) FROM sponsor_pool_matches mt
      WHERE mt.campaign_id = d.campaign_id AND mt.sponsor = d.sponsor
    ), 0)
)`;

// "expired" is not stored: it is an active campaign whose deadline has passed.
const STATUS_SQL = `CASE WHEN c.status = 'active' AND c.deadline < now() THEN 'expired' ELSE c.status END`;

const CAMPAIGN_COLUMNS = `
  c.id, c.kind, ${STATUS_SQL} AS status, c.creator, c.beneficiary, c.verifier,
  c.goal, c.raised, c.released, COALESCE(cl.claimed_total, 0)::text AS "claimedTotal",
  c.milestones, c.milestones_released AS "milestonesReleased",
  c.min_donation AS "minDonation", c.deadline, c.metadata_uri AS "metadataUri",
  c.created_at AS "createdAt", c.beneficiaries, c.milestone_due_dates AS "milestoneDueDates",
  COALESCE(dc.donor_count, 0) AS "donorCount",
  COALESCE(rc.refund_count, 0) AS "refundCount",
  CASE WHEN m.id IS NULL THEN NULL ELSE json_build_object(
    'title', m.title, 'summary', m.summary, 'location', m.location, 'organizer', m.organizer,
    'category', m.category, 'imageUrl', m.image_url
  ) END AS metadata`;

const DONOR_COUNTS_JOIN = `
  LEFT JOIN (
    SELECT campaign_id, count(DISTINCT donor)::int AS donor_count
    FROM donations
    GROUP BY campaign_id
  ) dc ON dc.campaign_id = c.id`;

/**
 * #231: distinct donors who have reclaimed a refund. With donorCount this shows refund progress
 * after a cancellation.
 */
const REFUND_COUNTS_JOIN = `
  LEFT JOIN (
    SELECT campaign_id, count(DISTINCT donor)::int AS refund_count
    FROM refunds
    GROUP BY campaign_id
  ) rc ON rc.campaign_id = c.id`;

const CLAIM_TOTALS_JOIN = `
  LEFT JOIN (
    SELECT campaign_id, sum(amount)::numeric AS claimed_total
    FROM milestone_claims
    GROUP BY campaign_id
  ) cl ON cl.campaign_id = c.id`;

const CSV_HEADERS = [
  'type',
  'createdAt',
  'campaignId',
  'actor',
  'amount',
  'milestoneIndex',
  'txHash',
  'eventId',
  'proofUri',
].join(',');

const notFoundCampaign = errorResponse('The campaign does not exist');

/** A paged response, `{ items }`, of the given item schema. */
function listOf(items: object) {
  return { type: 'object', properties: { items: { type: 'array', items } } };
}

const metadataProps = {
  title: { type: 'string' },
  summary: { type: 'string' },
  location: { type: 'string' },
  organizer: nullableString,
  category: nullableString,
  imageUrl: nullableString,
} as const;

const beneficiarySchema = {
  type: 'object',
  properties: {
    beneficiary: { type: 'string' },
    share: amount,
  },
} as const;

const campaignSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    kind: { type: 'string', enum: ['emergency', 'climate'] },
    status: { type: 'string', enum: ['active', 'completed', 'cancelled', 'expired'] },
    creator: { type: 'string' },
    beneficiary: { type: 'string' },
    beneficiaries: {
      type: 'array',
      items: beneficiarySchema,
      description: 'Split campaign beneficiaries and their shares in stroops',
    },
    verifier: { type: 'string' },
    goal: amount,
    raised: amount,
    released: amount,
    claimedTotal: amount,
    milestones: { type: 'array', items: amount, description: 'Amount of each milestone' },
    milestonesReleased: { type: 'integer' },
    deadline: dateTime,
    metadataUri: { type: 'string' },
    createdAt: dateTime,
    donorCount: { type: 'integer', description: 'Distinct donors' },
    refundCount: { type: 'integer', description: 'Distinct donors who have reclaimed a refund' },
    metadata: { type: ['object', 'null'], properties: metadataProps },
  },
} as const;

const proofRef = {
  type: ['object', 'null'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    note: { type: 'string' },
    files: { type: 'array', items: proofFile },
  },
} as const;

const approvalItem = {
  type: 'object',
  properties: {
    verifier: { type: 'string' },
    approvalsCount: { type: 'integer' },
    threshold: { type: 'integer' },
    txHash: { type: 'string' },
    createdAt: dateTime,
  },
} as const;

const rejectionItem = {
  type: 'object',
  properties: {
    verifier: { type: 'string' },
    reason: { type: 'integer' },
    detailsUri: { type: 'string' },
    txHash: { type: 'string' },
    createdAt: dateTime,
  },
} as const;

const milestoneSchema = {
  type: 'object',
  properties: {
    index: { type: 'integer' },
    amount,
    dueDate: nullableDateTime,
    released: { type: 'boolean' },
    releasedAt: nullableDateTime,
    txHash: nullableString,
    proofUri: nullableString,
    proof: proofRef,
    challengeState: { type: ['string', 'null'], enum: ['proposed', 'blocked', 'finalized', null] },
    readyAt: nullableDateTime,
    blockedBy: nullableString,
    approvals: { type: 'array', items: approvalItem },
    rejections: { type: 'array', items: rejectionItem },
  },
} as const;

const donationItem = {
  type: 'object',
  properties: {
    donor: { type: 'string' },
    amount,
    txHash: { type: 'string' },
    createdAt: dateTime,
  },
} as const;

const releaseItem = {
  type: 'object',
  properties: {
    index: { type: 'integer' },
    amount,
    fee: amount,
    netAmount: amount,
    proofUri: { type: 'string' },
    txHash: { type: 'string' },
    releasedAt: dateTime,
    proof: proofRef,
    recipients: {
      type: 'array',
      items: {
        type: 'object',
        properties: { recipient: { type: 'string' }, amount },
      },
    },
  },
} as const;

const proofItem = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    milestoneIndex: { type: 'integer' },
    note: { type: 'string' },
    files: { type: 'array', items: proofFile },
    createdAt: dateTime,
    usedByRelease: { type: 'boolean', description: 'Whether a milestone release uses this proof' },
  },
} as const;

const pledgeItem = {
  type: 'object',
  properties: {
    pledgeId: { type: 'string' },
    donor: { type: 'string' },
    pledgedAmount: amount,
    pulledAmount: amount,
    status: { type: 'string', enum: ['active', 'pulled', 'skipped', 'settled'] },
    skippedReason: nullableString,
    updatedAt: dateTime,
  },
} as const;

const emergencyAdvanceItem = {
  type: 'object',
  properties: {
    verifier: { type: 'string' },
    milestoneIndex: { type: 'integer' },
    amount,
    txHash: { type: 'string' },
    createdAt: dateTime,
  },
} as const;

const verifierChangeItem = {
  type: 'object',
  properties: {
    oldVerifier: { type: 'string' },
    newVerifier: { type: 'string' },
    txHash: { type: 'string' },
    ledger: { type: 'integer' },
    changedAt: dateTime,
  },
} as const;

const slashedBondItem = {
  type: 'object',
  properties: {
    verifier: { type: 'string' },
    amount,
    txHash: { type: 'string' },
    ledger: { type: 'integer' },
    slashedAt: dateTime,
  },
} as const;

export async function campaignRoutes(app: FastifyInstance) {
  app.get(
    '/campaigns/:id/sponsor-pool',
    documentRoute({
      tag: 'campaigns',
      summary: 'The sponsor pool balances and matches of one campaign',
      params: campaignIdParam,
      response: {
        200: {
          type: 'object',
          properties: {
            campaignId: { type: 'string' },
            sponsor: nullableString,
            sponsors: { type: 'array', items: { type: 'string' } },
            deposited: amount,
            matched: amount,
            returned: amount,
            remaining: amount,
            deposits: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  sponsor: { type: 'string' },
                  amount,
                  ratioBps: { type: 'integer' },
                  cap: amount,
                },
              },
            },
            matches: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  eventId: { type: 'string' },
                  sponsor: { type: 'string' },
                  donor: { type: 'string' },
                  donationAmount: amount,
                  matchedAmount: amount,
                  txHash: { type: 'string' },
                  createdAt: dateTime,
                },
              },
            },
          },
        },
        404: notFoundCampaign,
      },
    }),
    async (req, reply) => {
      const { id } = campaignIdParam.parse(req.params);
      const campaignId = id.toString();
      const exists = await app.db.query('SELECT 1 FROM campaigns WHERE id = $1', [campaignId]);
      if (!exists.rowCount) return notFound(reply, 'campaign');

      const [deposits, matches, returns] = await Promise.all([
        app.db.query<{ sponsor: string; amount: string; ratio_bps: number; cap: string }>(
          'SELECT sponsor, amount, ratio_bps, cap FROM sponsor_pool_deposits WHERE campaign_id = $1 ORDER BY created_at, event_id',
          [campaignId],
        ),
        app.db.query<{
          event_id: string;
          sponsor: string;
          donor: string;
          donation_amount: string;
          matched_amount: string;
          tx_hash: string;
          created_at: Date;
        }>(
          'SELECT event_id, sponsor, donor, donation_amount, matched_amount, tx_hash, created_at FROM sponsor_pool_matches WHERE campaign_id = $1 ORDER BY created_at, event_id',
          [campaignId],
        ),
        app.db.query<{ sponsor: string; amount: string }>(
          'SELECT sponsor, amount FROM sponsor_pool_returns WHERE campaign_id = $1',
          [campaignId],
        ),
      ]);
      const sum = (values: string[]) =>
        values.reduce((total, value) => total + BigInt(value), 0n).toString();
      const deposited = sum(deposits.rows.map((r) => r.amount));
      const matched = sum(matches.rows.map((r) => r.matched_amount));
      const returned = sum(returns.rows.map((r) => r.amount));
      return {
        campaignId,
        sponsor: deposits.rows.at(-1)?.sponsor ?? null,
        sponsors: [...new Set(deposits.rows.map((r) => r.sponsor))],
        deposited,
        matched,
        returned,
        remaining: (BigInt(deposited) - BigInt(matched) - BigInt(returned)).toString(),
        deposits: deposits.rows.map((r) => ({
          sponsor: r.sponsor,
          amount: r.amount,
          ratioBps: r.ratio_bps,
          cap: r.cap,
        })),
        matches: matches.rows.map((r) => ({
          eventId: r.event_id,
          sponsor: r.sponsor,
          donor: r.donor,
          donationAmount: r.donation_amount,
          matchedAmount: r.matched_amount,
          txHash: r.tx_hash,
          createdAt: r.created_at,
        })),
      };
    },
  );

  app.get(
    '/campaigns',
    documentRoute({
      tag: 'campaigns',
      summary: 'Campaigns, filtered, searched, sorted and paged',
      querystring: listQuery,
      response: {
        200: {
          type: 'object',
          properties: {
            items: { type: 'array', items: campaignSchema },
            total: { type: 'integer' },
          },
        },
        400: errorResponse('A query value is invalid'),
      },
    }),
    async (req) => {
      const q = listQuery.parse(req.query);
      const where: string[] = [];
      const params: unknown[] = [];
      const add = (sql: string, value: unknown) => {
        params.push(value);
        where.push(sql.replace('?', `$${params.length}`));
      };
      if (q.kind) add('c.kind = ?', q.kind);
      if (q.status) add(`${STATUS_SQL} = ?`, q.status);
      if (q.creator) add('c.creator = ?', q.creator);
      if (q.verifier) add('c.verifier = ?', q.verifier);
      if (q.matching !== undefined)
        where.push(q.matching ? ACTIVE_POOL_SQL : `NOT ${ACTIVE_POOL_SQL}`);

      // #2: full-text search across title, summary, location and organizer via the
      // stored tsvector column. When q.q is blank we skip the clause entirely so
      // existing filters work unchanged.
      let searchParamIndex: number | null = null;
      if (q.q) {
        params.push(q.q);
        searchParamIndex = params.length;
        where.push(`m.search_vector @@ websearch_to_tsquery('english', $${searchParamIndex})`);
      }

      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

      // When a full-text search term is present, rank by relevance first; otherwise
      // use the requested sort order.
      const orderBy = searchParamIndex
        ? `ts_rank(m.search_vector, websearch_to_tsquery('english', $${searchParamIndex})) DESC, c.created_at DESC`
        : SORT_MAP[q.sort];

      params.push(q.limit, q.offset);
      const { rows } = await app.db.query(
        `SELECT ${CAMPAIGN_COLUMNS}, count(*) OVER()::int AS total
       FROM campaigns c
       LEFT JOIN campaign_metadata m ON m.id = c.metadata_id
       ${DONOR_COUNTS_JOIN}
       ${REFUND_COUNTS_JOIN}
       ${CLAIM_TOTALS_JOIN}
       ${whereSql}
       ORDER BY ${orderBy}
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      const total = rows[0]?.total ?? 0;
      return { items: rows.map(({ total: _t, ...r }) => r), total };
    },
  );

  app.get(
    '/campaigns/:id',
    documentRoute({
      tag: 'campaigns',
      summary: 'One campaign with its milestones, releases and emergency advances',
      params: campaignIdParam,
      response: {
        200: {
          type: 'object',
          properties: {
            ...campaignSchema.properties,
            metadata: {
              type: ['object', 'null'],
              properties: { ...metadataProps, description: { type: 'string' } },
            },
            milestones: {
              type: 'array',
              items: milestoneSchema,
            },
            emergencyAdvances: { type: 'array', items: emergencyAdvanceItem },
          },
        },
        404: notFoundCampaign,
      },
    }),
    async (req, reply) => {
      const { id } = campaignIdParam.parse(req.params);
      const { rows } = await app.db.query(
        `SELECT ${CAMPAIGN_COLUMNS}, m.description AS "metadataDescription"
       FROM campaigns c
       LEFT JOIN campaign_metadata m ON m.id = c.metadata_id
       ${DONOR_COUNTS_JOIN}
       ${REFUND_COUNTS_JOIN}
       ${CLAIM_TOTALS_JOIN}
       WHERE c.id = $1`,
        [id.toString()],
      );
      const row = rows[0];
      if (!row) return notFound(reply, 'campaign');

      const [releasesRes, advancesRes, challengesRes, approvalsRes, rejectionsRes] = await Promise.all([
        app.db.query(
          `SELECT r.event_id, r.index, r.amount, r.fee, r.amount - r.fee AS "netAmount",
                  r.proof_uri AS "proofUri", r.tx_hash AS "txHash",
                  r.created_at AS "releasedAt",
                  CASE WHEN p.id IS NULL THEN NULL ELSE json_build_object(
                    'id', p.id, 'note', p.note, 'files', p.files) END AS proof
           FROM milestone_releases r LEFT JOIN proofs p ON p.id = r.proof_id
           WHERE r.campaign_id = $1`,
          [id.toString()],
        ),
        app.db.query(
          `SELECT verifier, milestone_index AS "milestoneIndex", amount, tx_hash AS "txHash", created_at AS "createdAt"
           FROM emergency_advances WHERE campaign_id=$1 ORDER BY created_at DESC`,
          [id.toString()],
        ),
        app.db.query(
          `SELECT milestone_index AS index, state, ready_at AS "readyAt", blocked_by AS "blockedBy"
           FROM milestone_challenge_state WHERE campaign_id=$1`,
          [id.toString()],
        ),
        app.db.query(
          `SELECT milestone_index AS index, verifier, approvals_count AS "approvalsCount", threshold,
                  tx_hash AS "txHash", created_at AS "createdAt"
           FROM milestone_approvals WHERE campaign_id=$1 ORDER BY created_at ASC, event_id ASC`,
          [id.toString()],
        ),
        app.db.query(
          `SELECT milestone_index AS index, verifier, reason, details_uri AS "detailsUri",
                  tx_hash AS "txHash", created_at AS "createdAt"
           FROM milestone_rejections WHERE campaign_id=$1 ORDER BY created_at DESC, event_id DESC`,
          [id.toString()],
        ),
      ]);
      const base = app.config.PUBLIC_BASE_URL;
      const paymentsRes = await app.db.query(
        `SELECT recipient, amount, tx_hash AS "txHash" FROM milestone_payments WHERE campaign_id=$1 ORDER BY created_at ASC, event_id ASC`,
        [id.toString()],
      );
      const paymentsByTx = new Map<string, { recipient: string; amount: string }[]>();
      for (const p of paymentsRes.rows) {
        const list = paymentsByTx.get(p.txHash) ?? [];
        list.push({ recipient: p.recipient, amount: p.amount });
        paymentsByTx.set(p.txHash, list);
      }
      const byIndex = new Map(releasesRes.rows.map((r) => [r.index, { ...r, recipients: paymentsByTx.get(r.txHash) ?? [] }]));
      const challengeByIndex = new Map(challengesRes.rows.map((r) => [r.index, r]));
      const approvalsByIndex = new Map<number, unknown[]>();
      for (const a of approvalsRes.rows) {
        const { index, ...rest } = a as { index: number } & Record<string, unknown>;
        (approvalsByIndex.get(index) ?? approvalsByIndex.set(index, []).get(index)!).push(rest);
      }
      const rejectionsByIndex = new Map<number, unknown[]>();
      for (const r of rejectionsRes.rows) {
        const { index, ...rest } = r as { index: number } & Record<string, unknown>;
        (rejectionsByIndex.get(index) ?? rejectionsByIndex.set(index, []).get(index)!).push(rest);
      }
      const { metadataDescription, milestoneDueDates, ...campaign } = row;
      const dueDates = Array.isArray(milestoneDueDates) ? milestoneDueDates : [];
      const milestones = (row.milestones as string[]).map((amount, index) => {
        const release = byIndex.get(index);
        const due = dueDates[index];
        const challenge = challengeByIndex.get(index);
        return {
          index,
          amount,
          dueDate: due != null ? new Date(Number(due) * 1000).toISOString() : null,
          released: Boolean(release),
          releasedAt: release?.releasedAt ?? null,
          fee: release?.fee ?? null,
          netAmount: release?.netAmount ?? null,
          txHash: release?.txHash ?? null,
          proofUri: release?.proofUri ?? null,
          proof: release?.proof ? normalizeProofFiles(release.proof, base) : null,
          challengeState: challenge?.state ?? null,
          readyAt: challenge?.readyAt ?? null,
          blockedBy: challenge?.blockedBy ?? null,
          approvals: approvalsByIndex.get(index) ?? [],
          rejections: rejectionsByIndex.get(index) ?? [],
        };
      });

      if (campaign.metadata) campaign.metadata.description = metadataDescription;
      return { ...campaign, milestones, emergencyAdvances: advancesRes.rows };
    },
  );

  app.get(
    '/campaigns/:id/proofs',
    documentRoute({
      tag: 'campaigns',
      summary: 'Proof files uploaded for a campaign, by milestone',
      params: campaignIdParam,
      querystring: pagination,
      response: { 200: listOf(proofItem), 404: notFoundCampaign },
    }),
    async (req, reply) => {
      const { id } = campaignIdParam.parse(req.params);
      const exists = await app.db.query('SELECT 1 FROM campaigns WHERE id = $1', [id.toString()]);
      if (!exists.rows[0]) return notFound(reply, 'campaign');
      const q = pagination.parse(req.query);
      const { rows } = await app.db.query(
        `SELECT p.id, p.milestone_index AS "milestoneIndex", p.note, p.files,
                p.created_at AS "createdAt", ${PROOF_USED_BY_RELEASE} AS "usedByRelease"
         FROM proofs p
         WHERE p.campaign_id = $1
         ORDER BY p.milestone_index ASC, p.created_at DESC, p.id ASC
         LIMIT $2 OFFSET $3`,
        [id.toString(), q.limit, q.offset],
      );
      const base = app.config.PUBLIC_BASE_URL;
      return {
        items: rows.map((row) => normalizeProofFiles(row, base)),
      };
    },
  );

  app.get(
    '/campaigns/:id/donations',
    documentRoute({
      tag: 'campaigns',
      summary: 'Donations to a campaign, newest first',
      params: campaignIdParam,
      querystring: pagination,
      response: { 200: listOf(donationItem), 404: notFoundCampaign },
    }),
    async (req, reply) => {
      const { id } = campaignIdParam.parse(req.params);
      const exists = await app.db.query('SELECT 1 FROM campaigns WHERE id = $1', [id.toString()]);
      if (!exists.rows[0]) return notFound(reply, 'campaign');
      const q = pagination.parse(req.query);
      const { rows } = await app.db.query(
        `SELECT donor, amount, tx_hash AS "txHash", created_at AS "createdAt"
       FROM donations WHERE campaign_id = $1
       ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
        [id.toString(), q.limit, q.offset],
      );
      return { items: rows };
    },
  );

  app.get(
    '/campaigns/:id/pledges',
    documentRoute({
      tag: 'campaigns',
      summary: 'Pledges made to a campaign and how much of each has been pulled',
      params: campaignIdParam,
      querystring: pagination,
      response: { 200: listOf(pledgeItem) },
    }),
    async (req) => {
      const { id } = campaignIdParam.parse(req.params);
      const q = pagination.parse(req.query);
      const { rows } = await app.db.query(
        `SELECT pledge_id AS "pledgeId", donor, pledged_amount AS "pledgedAmount", pulled_amount AS "pulledAmount", status, skipped_reason AS "skippedReason", updated_at AS "updatedAt" FROM pledges WHERE campaign_id=$1 ORDER BY updated_at DESC LIMIT $2 OFFSET $3`,
        [id.toString(), q.limit, q.offset],
      );
      return { items: rows };
    },
  );

  /**
   * GET /campaigns/:id/export.csv
   *
   * Returns a CSV file containing all donations, milestone releases, and refunds
   * for the specified campaign, suitable for auditor review.
   *
   * Columns: type, createdAt, campaignId, actor, amount, milestoneIndex, txHash, eventId, proofUri
   * proofUri is set for releases only and is empty for donations and refunds.
   *
   * Amounts are returned as-is from NUMERIC(39,0) columns, i.e., exact integer
   * strings in the token's smallest unit (stroops) with no floating-point conversion.
   *
   * Ordering: chronological (created_at ASC), with event_id as a tie-breaker.
   */
  app.get(
    '/campaigns/:id/export.csv',
    documentRoute({
      tag: 'campaigns',
      summary: 'CSV export of a campaign: donations, releases and refunds',
      params: campaignIdParam,
      response: {
        200: { type: 'string', description: 'A CSV file, sent as text/csv' },
        404: notFoundCampaign,
      },
    }),
    async (req, reply) => {
      const { id } = campaignIdParam.parse(req.params);

      // Verify the campaign exists.
      const exists = await app.db.query('SELECT 1 FROM campaigns WHERE id = $1', [id.toString()]);
      if (!exists.rows[0]) return notFound(reply, 'campaign');

      // Fetch all three record types in a single chronological query.
      // UNION ALL preserves every row; type column distinguishes them.
      // Amounts are NUMERIC(39,0) returned as strings by pool.ts type parsers.
      const { rows } = await app.db.query<{
        type: string;
        created_at: Date;
        campaign_id: string;
        actor: string | null;
        amount: string;
        milestone_index: number | null;
        tx_hash: string;
        event_id: string;
        proof_uri: string | null;
      }>(
        `SELECT 'donation'            AS type,
              created_at,
              campaign_id::text,
              donor                  AS actor,
              amount::text,
              NULL::integer          AS milestone_index,
              tx_hash,
              event_id,
              NULL::text             AS proof_uri
       FROM donations WHERE campaign_id = $1

       UNION ALL

       SELECT 'release'             AS type,
              created_at,
              campaign_id::text,
              NULL                   AS actor,
              amount::text,
              index                  AS milestone_index,
              tx_hash,
              event_id,
              proof_uri
       FROM milestone_releases WHERE campaign_id = $1

       UNION ALL

       SELECT 'refund'              AS type,
              created_at,
              campaign_id::text,
              donor                  AS actor,
              amount::text,
              NULL::integer          AS milestone_index,
              tx_hash,
              event_id,
              NULL::text             AS proof_uri
       FROM refunds WHERE campaign_id = $1

       ORDER BY created_at ASC, event_id ASC`,
        [id.toString()],
      );

      const lines: string[] = [];
      for (const row of rows) {
        lines.push(
          csvRow([
            row.type,
            row.created_at.toISOString(),
            row.campaign_id,
            row.actor,
            row.amount,
            row.milestone_index !== null ? String(row.milestone_index) : null,
            row.tx_hash,
            row.event_id,
            row.proof_uri,
          ]),
        );
      }

      const csv = csvDocument(CSV_HEADERS, lines);

      return reply
        .code(200)
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="campaign-${id.toString()}.csv"`)
        .send(csv);
    },
  );

  // #1: list refunds for a campaign, newest first
  app.get(
    '/campaigns/:id/refunds',
    documentRoute({
      tag: 'campaigns',
      summary: 'Refunds paid out from a campaign, newest first',
      params: campaignIdParam,
      querystring: pagination,
      response: { 200: listOf(donationItem), 404: notFoundCampaign },
    }),
    async (req, reply) => {
      const { id } = campaignIdParam.parse(req.params);
      const q = pagination.parse(req.query);

      // Verify campaign exists first
      const { rows: check } = await app.db.query('SELECT 1 FROM campaigns WHERE id = $1', [
        id.toString(),
      ]);
      if (!check.length) return notFound(reply, 'campaign');

      const { rows } = await app.db.query(
        `SELECT donor, amount, tx_hash AS "txHash", created_at AS "createdAt"
       FROM refunds WHERE campaign_id = $1
       ORDER BY created_at DESC, event_id DESC LIMIT $2 OFFSET $3`,
        [id.toString(), q.limit, q.offset],
      );
      return { items: rows };
    },
  );

  // #141: payout history for one campaign on its own, without the rest of the milestones.
  // Newest first. event_id breaks ties so paging stays stable when releases share a timestamp.
  const releasesDocs = documentRoute({
    tag: 'campaigns',
    summary: 'Milestone payouts of one campaign with their proofs, newest first',
    params: campaignIdParam,
    querystring: pagination,
    response: { 200: listOf(releaseItem), 404: notFoundCampaign },
  });

  app.get('/campaigns/:id/releases', releasesDocs, async (req, reply) => {
    const { id } = z.object({ id: z.coerce.bigint() }).parse(req.params);
    const q = pagination.parse(req.query);

    const exists = await app.db.query('SELECT 1 FROM campaigns WHERE id = $1', [id.toString()]);
    if (!exists.rows[0]) return notFound(reply, 'campaign');

    const { rows } = await app.db.query(
      `SELECT r.index, r.amount, r.fee, r.amount - r.fee AS "netAmount",
              r.proof_uri AS "proofUri", r.tx_hash AS "txHash",
              r.created_at AS "releasedAt",
              CASE WHEN p.id IS NULL THEN NULL ELSE json_build_object(
                'id', p.id, 'note', p.note, 'files', p.files) END AS proof
       FROM milestone_releases r
       LEFT JOIN proofs p ON p.id = r.proof_id
       WHERE r.campaign_id = $1
       ORDER BY r.created_at DESC, r.event_id DESC
       LIMIT $2 OFFSET $3`,
      [id.toString(), q.limit, q.offset],
    );
    const base = app.config.PUBLIC_BASE_URL;
    const txs = rows.map((r) => r.txHash);
    const paymentsRes = txs.length
      ? await app.db.query(
          `SELECT tx_hash AS "txHash", recipient, amount FROM milestone_payments WHERE campaign_id=$1 AND tx_hash = ANY($2::text[]) ORDER BY created_at ASC, event_id ASC`,
          [id.toString(), txs],
        )
      : { rows: [] as { txHash: string; recipient: string; amount: string }[] };
    const paymentsByTx = new Map<string, { recipient: string; amount: string }[]>();
    for (const p of paymentsRes.rows) {
      const list = paymentsByTx.get(p.txHash) ?? [];
      list.push({ recipient: p.recipient, amount: p.amount });
      paymentsByTx.set(p.txHash, list);
    }
    return {
      items: rows.map((r) => ({
        ...r,
        recipients: paymentsByTx.get(r.txHash) ?? [],
        proof: r.proof ? normalizeProofFiles(r.proof, base) : null,
      })),
    };
  });

  // #283: read-only history of verifier reassignments for a campaign. Each row is the
  // `vf_reass` event the contract emitted (src/stellar/events.ts), recorded by
  // src/indexer/store.ts. Newest first; event_id breaks ties within the same ledger.
  app.get(
    '/campaigns/:id/verifier-history',
    documentRoute({
      tag: 'campaigns',
      summary: 'Verifier reassignments of one campaign, newest first',
      params: campaignIdParam,
      querystring: pagination,
      response: { 200: listOf(verifierChangeItem), 404: notFoundCampaign },
    }),
    async (req, reply) => {
      const { id } = campaignIdParam.parse(req.params);
      const q = pagination.parse(req.query);

      const exists = await app.db.query('SELECT 1 FROM campaigns WHERE id = $1', [id.toString()]);
      if (!exists.rows[0]) return notFound(reply, 'campaign');

      const { rows } = await app.db.query(
        `SELECT old_verifier AS "oldVerifier", new_verifier AS "newVerifier",
                tx_hash AS "txHash", ledger, created_at AS "changedAt"
         FROM verifier_reassignments
         WHERE campaign_id = $1
         ORDER BY created_at DESC, event_id DESC
         LIMIT $2 OFFSET $3`,
        [id.toString(), q.limit, q.offset],
      );
      return { items: rows };
    },
  );

  // #284: read-only report of funds recovered from slashed verifier bonds for a
  // campaign. Does not change slashing behaviour: `bond_slashed` events are already
  // recorded into `verifier_bond_events` by src/indexer/store.ts, this just surfaces
  // them. Itemized rows plus the running total, since a campaign can have more than
  // one slash (e.g. a reassigned verifier who was later slashed too).
  app.get(
    '/campaigns/:id/slashed-bonds',
    documentRoute({
      tag: 'campaigns',
      summary: 'Verifier bonds slashed on one campaign, with the total recovered',
      params: campaignIdParam,
      querystring: pagination,
      response: {
        200: {
          type: 'object',
          properties: {
            items: { type: 'array', items: slashedBondItem },
            recoveredTotal: amount,
          },
        },
        404: notFoundCampaign,
      },
    }),
    async (req, reply) => {
      const { id } = campaignIdParam.parse(req.params);
      const q = pagination.parse(req.query);

      const exists = await app.db.query('SELECT 1 FROM campaigns WHERE id = $1', [id.toString()]);
      if (!exists.rows[0]) return notFound(reply, 'campaign');

      const [{ rows }, totalRow] = await Promise.all([
        app.db.query(
          `SELECT verifier, amount, tx_hash AS "txHash", ledger, created_at AS "slashedAt"
           FROM verifier_bond_events
           WHERE campaign_id = $1 AND event_type = 'slashed'
           ORDER BY created_at DESC, event_id DESC
           LIMIT $2 OFFSET $3`,
          [id.toString(), q.limit, q.offset],
        ),
        app.db.query<{ total: string | null }>(
          `SELECT COALESCE(sum(amount), 0)::text AS total
           FROM verifier_bond_events WHERE campaign_id = $1 AND event_type = 'slashed'`,
          [id.toString()],
        ),
      ]);
      return { items: rows, recoveredTotal: totalRow.rows[0]?.total ?? '0' };
    },
  );

  // #285: read-only report of when a campaign's on-chain storage is next due to expire.
  // Mirrors the keeper's own math (src/indexer/keeper.ts): the anchor ledger is the last
  // ledger the keeper bumped the TTL at, or the campaign's creation ledger if it never
  // has been; storage expires `CAMPAIGN_TTL_LEDGERS` ledgers after that anchor. The
  // estimated timestamp assumes Stellar's ~5s average ledger close time (docs/GLOSSARY.md)
  // and is therefore approximate, not authoritative.
  const LEDGER_CLOSE_SECONDS = 5;
  app.get(
    '/campaigns/:id/storage-expiry',
    documentRoute({
      tag: 'campaigns',
      summary: 'When the on-chain storage of one campaign is next due to expire (estimate)',
      params: campaignIdParam,
      response: {
        200: {
          type: 'object',
          properties: {
            campaignId: { type: 'string' },
            anchorLedger: { type: 'integer' },
            campaignTtlLedgers: { type: 'integer' },
            expirationLedger: { type: 'integer' },
            currentLedger: { type: ['integer', 'null'] },
            ledgersRemaining: { type: ['integer', 'null'] },
            estimatedExpiresAt: nullableDateTime,
          },
        },
        404: notFoundCampaign,
      },
    }),
    async (req, reply) => {
      const { id } = campaignIdParam.parse(req.params);
      const [{ rows }, state] = await Promise.all([
        app.db.query<{
          created_ledger: number;
          ttl_extended_ledger: number | null;
        }>(`SELECT created_ledger, ttl_extended_ledger FROM campaigns WHERE id = $1`, [
          id.toString(),
        ]),
        app.db.query<{ latest_ledger: string | null; updated_at: Date | null }>(
          `SELECT latest_ledger, updated_at FROM indexer_state WHERE id = 1`,
        ),
      ]);
      const campaign = rows[0];
      if (!campaign) return notFound(reply, 'campaign');

      const anchorLedger = campaign.ttl_extended_ledger ?? campaign.created_ledger;
      const ttlLedgers = app.config.CAMPAIGN_TTL_LEDGERS;
      const expirationLedger = anchorLedger + ttlLedgers;

      const currentLedger = state.rows[0]?.latest_ledger
        ? Number(state.rows[0].latest_ledger)
        : null;
      const observedAt = state.rows[0]?.updated_at ?? null;
      const ledgersRemaining = currentLedger !== null ? expirationLedger - currentLedger : null;
      const estimatedExpiresAt =
        ledgersRemaining !== null && observedAt
          ? new Date(observedAt.getTime() + ledgersRemaining * LEDGER_CLOSE_SECONDS * 1000)
          : null;

      return {
        campaignId: id.toString(),
        anchorLedger,
        campaignTtlLedgers: ttlLedgers,
        expirationLedger,
        currentLedger,
        ledgersRemaining,
        estimatedExpiresAt,
      };
    },
  );
}
