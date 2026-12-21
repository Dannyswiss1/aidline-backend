import type { FastifyInstance } from 'fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import type { Db } from '../src/db/pool.js';
import { reindexCampaigns } from '../src/indexer/reindex.js';
import type { ChainCampaign } from '../src/stellar/contract.js';
import { chainCampaign, CONTRACT_ID, resetDb, setupApp } from './helpers.js';

const { app, db } = (await setupApp()) as { app: FastifyInstance; db: Db };

/** Serves campaigns from memory in place of the Soroban contract. */
class FakeContract {
  campaigns = new Map<bigint, ChainCampaign>();

  async getCampaignCount(): Promise<bigint> {
    return BigInt(this.campaigns.size);
  }

  async getCampaign(id: bigint): Promise<ChainCampaign> {
    const campaign = this.campaigns.get(id);
    if (!campaign) throw new Error(`no campaign ${id}`);
    return campaign;
  }
}

describe('reindex', () => {
  beforeEach(() => resetDb(db));
  afterAll(async () => {
    await app.close();
  });

  it('restores every campaign from the contract and resets the cursor', async () => {
    const contract = new FakeContract();
    for (const id of [1n, 2n, 3n]) {
      contract.campaigns.set(id, chainCampaign({ id, status: 'active' }));
    }
    await db.query(
      `INSERT INTO indexer_state (id, cursor, last_ledger, updated_at)
       VALUES (1, 'stale-cursor', 99, now())
       ON CONFLICT (id) DO UPDATE SET cursor = 'stale-cursor', last_ledger = 99`,
    );

    const count = await reindexCampaigns({
      db,
      source: {} as never,
      contract: contract as never,
      contractId: CONTRACT_ID,
      startLedger: 10,
      pollMs: 1000,
      log: app.log,
    });

    expect(count).toBe(3);
    const { rows } = await db.query<{ id: string }>(
      'SELECT id::text AS id FROM campaigns ORDER BY id',
    );
    expect(rows.map((r) => r.id)).toEqual(['1', '2', '3']);
    const state = await db.query<{ cursor: string | null }>(
      'SELECT cursor FROM indexer_state WHERE id = 1',
    );
    expect(state.rows[0]?.cursor).toBeNull();
  });
});
