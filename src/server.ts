import { pathToFileURL } from 'node:url';

import { Keypair, rpc } from '@stellar/stellar-sdk';
import type { FastifyBaseLogger } from 'fastify';

import { buildApp } from './app.js';
import { type Config, contractIds, loadConfig } from './config.js';
import { migrate } from './db/migrate.js';
import { createPool, type Db } from './db/pool.js';
import { Indexer } from './indexer/indexer.js';
import { startTtlKeeperScheduler } from './indexer/keeper.js';
import { startDailySnapshotScheduler } from './indexer/stats.js';
import { startGdacsScheduler } from './jobs/gdacs.js';
import { startNoncePruner } from './lib/auth.js';
import { AidlineContract } from './stellar/contract.js';
import { createHttpSend, startWebhookDispatcher } from './webhooks/dispatcher.js';

const config = loadConfig();

export interface ConnectWithRetryOptions {
  maxAttempts?: number;
  baseMs?: number;
  sleep?: (ms: number) => Promise<void>;
  createPool?: (url: string) => Db;
}

export async function connectWithRetry(
  url: string,
  {
    maxAttempts = 10,
    baseMs = 1000,
    sleep,
    createPool: create = createPool,
  }: ConnectWithRetryOptions = {},
): Promise<Db> {
  const wait = sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let attempt = 0;
  while (true) {
    attempt += 1;
    const pool = create(url);
    try {
      // Probe the connection
      await pool.query('SELECT 1');
      return pool;
    } catch (err) {
      await pool.end().catch(() => {});
      if (attempt >= maxAttempts) throw err;
      const delay = Math.min(baseMs * 2 ** (attempt - 1), 30_000);
      console.warn(
        `[boot] DB not ready (attempt ${attempt}/${maxAttempts}), retrying in ${delay}ms…`,
      );
      await wait(delay);
    }
  }
}

/**
 * #263: the keeper key only extends TTLs, so it must not be the contract admin. Otherwise a leaked
 * server environment would give full control of the contract. The admin set comes from the indexed
 * admin events, so this check reflects what the indexer has seen.
 */
export async function warnIfKeeperIsAdmin(
  db: Db,
  keeperPublicKey: string,
  config: Config,
  log: FastifyBaseLogger,
): Promise<void> {
  const { rows } = await db.query<{ admin: string; action: 'added' | 'removed' }>(
    'SELECT admin, action FROM admin_changes ORDER BY created_at ASC, ledger ASC, event_id ASC',
  );
  const admins = new Set<string>();
  for (const row of rows) {
    if (row.action === 'added') admins.add(row.admin);
    else admins.delete(row.admin);
  }
  if (!admins.has(keeperPublicKey)) return;

  const message =
    'the keeper key is the contract admin. A leaked server environment would give full control of the contract. Use a separate, low balance keeper key (see docs/DEPLOYMENT.md).';
  if (config.NODE_ENV === 'production' && !config.KEEPER_ALLOW_ADMIN_KEY) {
    throw new Error(`refusing to start: ${message} Set KEEPER_ALLOW_ADMIN_KEY=true to override.`);
  }
  log.warn(`!!! SECURITY WARNING: ${message}`);
}

async function main() {
  const db = await connectWithRetry(config.DATABASE_URL, {
    createPool: (url) =>
      createPool(url, {
        max: config.DATABASE_POOL_MAX,
        statementTimeoutMs: config.DATABASE_STATEMENT_TIMEOUT_MS,
      }),
  });
  await migrate(db);

  // Read only contract calls are simulations, so the API can use them even when the
  // indexer is turned off. Without a contract id, `/verifiers/:address` simply omits
  // the on chain statistics.
  const server = config.AIDLINE_CONTRACT_ID
    ? new rpc.Server(config.AIDLINE_RPC_URL, {
        allowHttp: config.AIDLINE_RPC_URL.startsWith('http://'),
      })
    : null;
  const reader = server
    ? new AidlineContract(server, config.AIDLINE_CONTRACT_ID, config.networkPassphrase)
    : undefined;

  const app = await buildApp(
    config,
    db,
    { logger: process.stdout.isTTY ? { transport: { target: 'pino-pretty' } } : true },
    { verifierStats: reader },
  );

  let indexer: Indexer | null = null;
  let keeperTimer: NodeJS.Timeout | null = null;
  if (config.INDEXER_ENABLED && server && reader) {
    if (config.AIDLINE_KEEPER_SECRET) {
      let keeper: Keypair | null = null;
      try {
        keeper = Keypair.fromSecret(config.AIDLINE_KEEPER_SECRET);
      } catch (err) {
        app.log.error({ err }, 'keeper disabled: AIDLINE_KEEPER_SECRET is not a valid secret key');
      }
      if (keeper) {
        await warnIfKeeperIsAdmin(db, keeper.publicKey(), config, app.log);
        const extender = new AidlineContract(
          server,
          config.AIDLINE_CONTRACT_ID,
          config.networkPassphrase,
          keeper,
        );
        keeperTimer = startTtlKeeperScheduler(db, extender, app.log.child({ module: 'keeper' }), {
          intervalMs: config.KEEPER_INTERVAL_MS,
          campaignTtlLedgers: config.CAMPAIGN_TTL_LEDGERS,
          thresholdLedgers: config.KEEPER_TTL_THRESHOLD_LEDGERS,
          maxCampaignsPerSweep: config.KEEPER_MAX_CAMPAIGNS_PER_SWEEP,
          feeBudgetStroops: config.KEEPER_FEE_BUDGET_STROOPS,
        });
      }
    } else {
      app.log.warn('keeper disabled: set AIDLINE_KEEPER_SECRET to extend campaign TTLs');
    }

    indexer = new Indexer({
      db,
      source: server,
      contract: reader,
      contractId: config.AIDLINE_CONTRACT_ID,
      contractIds: contractIds(config),
      startLedger: config.INDEXER_START_LEDGER,
      pollMs: config.INDEXER_POLL_MS,
      log: app.log.child({ module: 'indexer' }),
      cache: app.cache,
      onCommit: (events) => app.streams.publish(events),
    });
    indexer.start();
  } else {
    app.log.warn('indexer disabled: set AIDLINE_CONTRACT_ID to index contract events');
  }

  const statsTimer = startDailySnapshotScheduler(db, app.log.child({ module: 'stats' }));

  const gdacsScheduler = config.GDACS_ENABLED
    ? startGdacsScheduler(
        db,
        config.GDACS_FEED_URL,
        config.GDACS_POLL_MS,
        app.log.child({ module: 'gdacs' }),
      )
    : null;
  const webhookTimer = startWebhookDispatcher(
    db,
    app.log.child({ module: 'webhooks' }),
    config.WEBHOOK_MAX_ATTEMPTS,
    config.WEBHOOK_POLL_MS,
    config.WEBHOOK_DELIVERY_RETENTION_DAYS,
    createHttpSend({ allowPrivate: config.WEBHOOK_ALLOW_PRIVATE_URLS }),
  );

  const nonceTimer = startNoncePruner(db, app.log.child({ module: 'auth' }));

  const shutdown = async () => {
    indexer?.stop();
    if (keeperTimer) clearInterval(keeperTimer);
    clearInterval(statsTimer);
    gdacsScheduler?.stop();
    clearInterval(webhookTimer);
    clearInterval(nonceTimer);
    await app.close();
    await db.end();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.listen({ port: config.PORT, host: config.HOST });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
