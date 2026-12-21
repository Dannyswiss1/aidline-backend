import { pathToFileURL } from 'node:url';

import { rpc } from '@stellar/stellar-sdk';
import { loadConfig } from '../config.js';
import { createPool } from '../db/pool.js';
import { migrate } from '../db/migrate.js';
import { Indexer } from './indexer.js';
import { AidlineContract } from '../stellar/contract.js';

export type ReindexOptions = ConstructorParameters<typeof Indexer>[0];

/**
 * Rebuilds every campaign row from the contract and resets the sync cursor. Returns the number of
 * campaigns read from the contract (#267). Has no side effects on import, so tests can call it.
 */
export function reindexCampaigns(opts: ReindexOptions): Promise<number> {
  return new Indexer(opts).reindex();
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (!config.AIDLINE_CONTRACT_ID)
    throw new Error('AIDLINE_CONTRACT_ID is required for reindexing');
  const db = createPool(config.DATABASE_URL, { max: config.DATABASE_POOL_MAX });
  await migrate(db);
  const server = new rpc.Server(config.AIDLINE_RPC_URL, {
    allowHttp: config.AIDLINE_RPC_URL.startsWith('http://'),
  });
  const count = await reindexCampaigns({
    db,
    source: server,
    contract: new AidlineContract(server, config.AIDLINE_CONTRACT_ID, config.networkPassphrase),
    contractId: config.AIDLINE_CONTRACT_ID,
    startLedger: config.INDEXER_START_LEDGER,
    pollMs: config.INDEXER_POLL_MS,
    log: console as never,
  });
  console.log(`reindexed ${count} campaigns; event history resumes on the next indexer sync`);
  await db.end();
}

// Run only when executed directly, not when imported by a test.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
