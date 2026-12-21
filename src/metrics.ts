import { timingSafeEqual } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';

/** Soroban RPC call duration by method and outcome. Registered on each app's registry below. */
export const rpcCallDuration = new Histogram({
  name: 'aidline_rpc_call_duration_seconds',
  help: 'Soroban RPC call duration in seconds by method and outcome',
  labelNames: ['method', 'outcome'],
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [],
});

/** Open `GET /events` requests refused with 503 because the stream limit was reached. */
export const streamRefused = new Counter({
  name: 'aidline_stream_refused_total',
  help: 'GET /events requests refused because the stream limit was reached',
  registers: [],
});

/** Response cache lookups by key prefix (for example `stats`, `releases`) and result. */
export const cacheRequests = new Counter({
  name: 'aidline_cache_requests_total',
  help: 'Response cache lookups by key prefix and result',
  labelNames: ['prefix', 'result'],
  registers: [],
});

/** Keeper TTL extension attempts by outcome. */
export const keeperBumps = new Counter({
  name: 'aidline_keeper_bumps_total',
  help: 'Keeper TTL extension attempts by outcome',
  labelNames: ['outcome'],
  registers: [],
});

/** Last successful run of a background job, as Unix seconds. Alert when `time() - value` grows (#261). */
export const jobLastSuccess = new Gauge({
  name: 'aidline_job_last_success_timestamp_seconds',
  help: 'Unix time of the last successful run of a background job',
  labelNames: ['job'],
  registers: [],
});

/** Failed runs of a background job (#261). */
export const jobFailures = new Counter({
  name: 'aidline_job_failures_total',
  help: 'Failed runs of a background job',
  labelNames: ['job'],
  registers: [],
});

export function recordJobSuccess(job: string): void {
  jobLastSuccess.set({ job }, Date.now() / 1000);
}

export function recordJobFailure(job: string): void {
  jobFailures.inc({ job });
}

/** Webhook delivery attempts by outcome: `delivered`, `retried` (will try again) or `failed` (gave up). */
export const webhookDeliveries = new Counter({
  name: 'aidline_webhook_deliveries_total',
  help: 'Webhook delivery attempts by outcome',
  labelNames: ['outcome'],
  registers: [],
});

export type RpcMethod = 'getEvents' | 'simulateTransaction' | 'sendTransaction';

/** Times one RPC call and records it as `success` or `error`; errors are re-thrown unchanged. */
export async function timeRpcCall<T>(method: RpcMethod, call: () => Promise<T>): Promise<T> {
  const end = rpcCallDuration.startTimer({ method });
  try {
    const result = await call();
    end({ outcome: 'success' });
    return result;
  } catch (err) {
    end({ outcome: 'error' });
    throw err;
  }
}

/**
 * Registers `GET /metrics` in Prometheus text format.
 *
 * Called directly on the root app, not through `app.register`, so the request hook below covers
 * every route instead of staying inside a plugin scope.
 *
 * Route labels use the route pattern (`/campaigns/:id`), never the raw URL, so label cardinality
 * stays bounded. Requests that match no route are grouped under `unmatched`.
 */
export function registerMetrics(app: FastifyInstance) {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });

  const requests = new Counter({
    name: 'aidline_http_requests_total',
    help: 'HTTP requests by method, route and status code',
    labelNames: ['method', 'route', 'status'],
    registers: [registry],
  });

  const duration = new Histogram({
    name: 'aidline_http_request_duration_seconds',
    help: 'HTTP request duration in seconds by method and route',
    labelNames: ['method', 'route'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [registry],
  });

  registry.registerMetric(rpcCallDuration);
  registry.registerMetric(streamRefused);
  registry.registerMetric(cacheRequests);
  registry.registerMetric(keeperBumps);
  registry.registerMetric(jobLastSuccess);
  registry.registerMetric(jobFailures);
  registry.registerMetric(webhookDeliveries);

  new Gauge({
    name: 'aidline_stream_open_connections',
    help: 'Open GET /events streams in this process',
    registers: [registry],
    collect() {
      this.set(app.streams.size);
    },
  });

  // The indexer gauges read the same row as /health, at scrape time, so they are never stale.
  const ledgerGauge = (name: string, help: string, column: string) =>
    new Gauge({
      name,
      help,
      registers: [registry],
      async collect() {
        try {
          const { rows } = await app.db.query<Record<string, number | null>>(
            `SELECT ${column} AS value FROM indexer_state WHERE id = 1`,
          );
          const value = rows[0]?.value;
          if (value !== null && value !== undefined) this.set(Number(value));
        } catch (err) {
          app.log.warn({ err }, 'could not read indexer_state for metrics');
        }
      },
    });

  ledgerGauge('aidline_indexed_ledger', 'Last ledger the indexer has processed', 'last_ledger');
  ledgerGauge('aidline_latest_ledger', 'Latest ledger seen from the network', 'latest_ledger');
  ledgerGauge(
    'aidline_indexer_lag_ledgers',
    'Ledgers between the network tip and the indexer (0 means caught up)',
    'latest_ledger - last_ledger',
  );

  // Indexed-event totals are read from the durable event table so restarts do
  // not reset the counters. The unknown bucket makes newly deployed contract
  // events visible without requiring a metrics code change first.
  new Gauge({
    name: 'aidline_indexed_events_total',
    help: 'Indexed events by decoded event type',
    labelNames: ['event_type'],
    registers: [registry],
    async collect() {
      try {
        const { rows } = await app.db.query<{ event_type: string; count: number }>(
          'SELECT event_type, count(*)::int AS count FROM indexed_events GROUP BY event_type',
        );
        for (const row of rows) this.set({ event_type: row.event_type }, row.count);
      } catch (err) {
        app.log.warn({ err }, 'could not read indexed event totals for metrics');
      }
    },
  });

  new Gauge({
    name: 'aidline_indexer_seconds_since_sync',
    help: 'Seconds elapsed since the last successful indexer sync (-1 when never synced)',
    registers: [registry],
    async collect() {
      try {
        const { rows } = await app.db.query<{ updated_at: Date | string | null }>(
          'SELECT updated_at FROM indexer_state WHERE id = 1',
        );
        const last = rows[0]?.updated_at;
        this.set(last ? Math.max(0, (Date.now() - new Date(last).getTime()) / 1000) : -1);
      } catch (err) {
        app.log.warn({ err }, 'could not read indexer sync age for metrics');
      }
    },
  });

  // Deliveries waiting for a retry. A rising value means a receiver has been failing.
  new Gauge({
    name: 'aidline_webhook_deliveries_waiting_retry',
    help: 'Webhook deliveries waiting for a retry after a failed attempt',
    registers: [registry],
    async collect() {
      try {
        const { rows } = await app.db.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM webhook_deliveries WHERE status = 'pending' AND attempts > 0",
        );
        this.set(rows[0]?.count ?? 0);
      } catch (err) {
        app.log.warn({ err }, 'could not read webhook retry backlog for metrics');
      }
    },
  });

  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    if (route === '/metrics') return;
    requests.inc({ method: req.method, route, status: String(reply.statusCode) });
    duration.observe({ method: req.method, route }, reply.elapsedTime / 1000);
  });

  app.get('/metrics', { schema: { hide: true } }, async (req, reply) => {
    const expectedToken = app.config.METRICS_TOKEN;
    if (expectedToken) {
      const match = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '');
      const supplied = match?.[1];
      const expectedBytes = Buffer.from(expectedToken);
      const suppliedBytes = Buffer.from(supplied ?? '');
      if (
        !supplied ||
        suppliedBytes.length !== expectedBytes.length ||
        !timingSafeEqual(suppliedBytes, expectedBytes)
      ) {
        return reply.code(401).send({
          error: 'unauthorized',
          message: 'Metrics authorization required',
        });
      }
    }
    reply.header('content-type', registry.contentType);
    return registry.metrics();
  });
}
