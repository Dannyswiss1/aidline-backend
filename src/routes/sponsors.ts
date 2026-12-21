import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { stellarAddress } from '../lib/http.js';
import { amount } from '../lib/openapi.js';

const poolSchema = {
  type: 'object',
  properties: {
    campaignId: { type: 'string' },
    deposited: amount,
    matched: amount,
    returned: amount,
  },
} as const;

const sponsorSchema = {
  type: 'object',
  properties: {
    address: { type: 'string' },
    totals: {
      type: 'object',
      properties: { deposited: amount, matched: amount, returned: amount },
    },
    pools: { type: 'array', items: poolSchema },
  },
} as const;

interface PoolRow {
  campaignId: string;
  deposited: string;
  matched: string;
  returned: string;
}

export async function sponsorRoutes(app: FastifyInstance) {
  app.get(
    '/sponsors/:address',
    {
      schema: {
        tags: ['sponsors'],
        summary: 'What a sponsor deposited, had matched and got back, per campaign',
        response: { 200: sponsorSchema },
      },
    },
    async (req) => {
      const { address } = z.object({ address: stellarAddress }).parse(req.params);

      const { rows } = await app.db.query<PoolRow>(
        `WITH dep AS (
           SELECT campaign_id, sum(amount) AS deposited, min(created_at) AS first_at
           FROM sponsor_pool_deposits WHERE sponsor = $1 GROUP BY campaign_id
         ), mat AS (
           SELECT campaign_id, sum(matched_amount) AS matched
           FROM sponsor_pool_matches WHERE sponsor = $1 GROUP BY campaign_id
         ), ret AS (
           SELECT campaign_id, sum(amount) AS returned
           FROM sponsor_pool_returns WHERE sponsor = $1 GROUP BY campaign_id
         )
         SELECT dep.campaign_id::text AS "campaignId",
                dep.deposited::text AS deposited,
                COALESCE(mat.matched, 0)::text AS matched,
                COALESCE(ret.returned, 0)::text AS returned
         FROM dep
         LEFT JOIN mat USING (campaign_id)
         LEFT JOIN ret USING (campaign_id)
         ORDER BY dep.first_at, dep.campaign_id`,
        [address],
      );

      const totals = { deposited: 0n, matched: 0n, returned: 0n };
      for (const row of rows) {
        totals.deposited += BigInt(row.deposited);
        totals.matched += BigInt(row.matched);
        totals.returned += BigInt(row.returned);
      }

      return {
        address,
        totals: {
          deposited: totals.deposited.toString(),
          matched: totals.matched.toString(),
          returned: totals.returned.toString(),
        },
        pools: rows,
      };
    },
  );
}
