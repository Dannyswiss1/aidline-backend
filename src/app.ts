import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';

import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import helmet from '@fastify/helmet';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyServerOptions } from 'fastify';
import { ZodError } from 'zod';

import { ResponseCache } from './lib/cache.js';
import { EventStreamHub } from './lib/stream.js';
import type { Config } from './config.js';
import { isConnectionError, type Db } from './db/pool.js';
import { notFound } from './lib/http.js';
import { registerMetrics } from './metrics.js';
import { alertRoutes } from './routes/alerts.js';
import { campaignRoutes } from './routes/campaigns.js';
import { donorRoutes, receiptRoutes } from './routes/donors.js';
import { eventRoutes } from './routes/events.js';
import { metaRoutes } from './routes/meta.js';
import { metadataRoutes } from './routes/metadata.js';
import { proofRoutes } from './routes/proofs.js';
import { coverRoutes } from './routes/covers.js';
import { releaseRoutes } from './routes/releases.js';
import { sponsorRoutes } from './routes/sponsors.js';
import { verifierRoutes } from './routes/verifiers.js';
import { webhookRoutes } from './routes/webhooks.js';
import type { VerifierStatsReader } from './stellar/contract.js';
import { createStorage, type StorageDriver } from './storage/index.js';

const gzipAsync = promisify(gzip);
const COMPRESSIBLE_TYPES = /^(application\/json|application\/javascript|text\/)/;
const MIN_COMPRESS_BYTES = 1024;
const DATABASE_RETRY_AFTER_SECONDS = '10';

declare module 'fastify' {
  interface FastifyInstance {
    db: Db;
    config: Config;
    cache: ResponseCache;
    streams: EventStreamHub;
    storage: StorageDriver;
    /** Read side of the contract for `verifier_stats`. Null when no contract is configured. */
    verifierStats: VerifierStatsReader | null;
  }
}

/** Contract access the routes need. `server.ts` passes the real contract; tests pass fakes. */
export interface AppServices {
  verifierStats?: VerifierStatsReader;
}

/** Same file for `src/app.ts` and `dist/app.js`, so one level up is the package root. */
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

/** Last path segment reduced to characters that are safe inside a quoted header value (#273). */
function safeDownloadName(key: string): string {
  const base = (key.split('/').pop() ?? '').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  return base || 'download';
}

export async function buildApp(
  config: Config,
  db: Db,
  opts: FastifyServerOptions = { logger: true },
  services: AppServices = {},
) {
  const redactHeaders = [
    'authorization',
    'proxy-authorization',
    'cookie',
    'set-cookie',
    'token',
    'access-token',
    'refresh-token',
    'id-token',
    'session-token',
    'api-token',
    'x-access-token',
    'x-refresh-token',
    'x-id-token',
    'x-session-token',
    'x-api-token',
    'x-bearer-token',
    'x-csrf-token',
    'x-token',
    'x-api-key',
    'api-key',
    'x-auth-token',
  ];
  const loggerOptions = typeof opts.logger === 'object' && opts.logger !== null ? opts.logger : {};
  const logger =
    opts.logger === false
      ? false
      : {
          ...loggerOptions,
          redact: {
            paths: redactHeaders.flatMap((header) => [
              `req.headers.${header}`,
              `headers.${header}`,
            ]),
            censor: '[Redacted]',
          },
        };
  // Accept a bounded, safe incoming ID; otherwise generate one. This same ID is used in
  // response headers and completion logs.
  const app = Fastify({
    ...opts,
    logger,
    genReqId: (req) => {
      const incomingId = req.headers['x-request-id'];
      return typeof incomingId === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(incomingId)
        ? incomingId
        : randomUUID();
    },
    requestIdHeader: false,
  });
  app.decorate('db', db);
  app.decorate('config', config);
  app.decorate('cache', new ResponseCache());
  app.decorate('storage', createStorage(config));
  app.decorate('verifierStats', services.verifierStats ?? null);
  app.decorate('streams', new EventStreamHub(config.STREAM_MAX_CLIENTS));
  // Routes validate input with zod. The JSON schemas on routes exist for the OpenAPI document
  // and response serialization, so Fastify must not validate with them as well.
  app.setValidatorCompiler(() => () => true);

  // Hardening headers (nosniff, frame-ancestors via X-Frame-Options, referrer policy, HSTS).
  // The CSP is off because this is a JSON API plus the Swagger UI, which needs inline scripts.
  // Cross-origin resource policy must allow other origins, or the frontend could not show proof
  // images served from /uploads.
  await app.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  });
  if (config.corsOrigins === true && config.NODE_ENV === 'production') {
    app.log.warn('CORS_ORIGINS is "*": every origin is allowed');
  }
  await app.register(cors, { origin: config.corsOrigins });
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });
  // Form fields are capped too: the proof form has three fields, and the note is at most 2000
  // characters, so the 8 KB field limit leaves room for multi-byte text (#272).
  await app.register(multipart, {
    limits: {
      fileSize: 5 * 1024 * 1024,
      files: 5,
      fields: 10,
      fieldSize: 8 * 1024,
      fieldNameSize: 100,
    },
  });

  app.addHook('onResponse', (req, reply, done) => {
    req.log.info(
      {
        reqId: req.id,
        method: req.method,
        route: req.routeOptions.url ?? 'unmatched',
        status: reply.statusCode,
        duration: reply.elapsedTime,
      },
      'request completed',
    );
    done();
  });

  // OpenAPI spec, register before routes so all of them are picked up.
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Aidline API',
        description:
          'API and Soroban event indexer for Aidline, transparent funding for disaster relief and climate action.',
        version: pkg.version,
      },
      servers: [{ url: config.PUBLIC_BASE_URL }],
      tags: [
        { name: 'platform', description: 'Health, config and aggregate statistics' },
        { name: 'campaigns', description: 'Campaign listings and per-campaign data' },
        { name: 'metadata', description: 'Off-chain campaign metadata' },
        { name: 'releases', description: 'Milestone payout history' },
        { name: 'proofs', description: 'Verifier evidence uploads' },
        { name: 'covers', description: 'Campaign cover photo uploads' },
        { name: 'verifiers', description: 'Verifier profiles and applications' },
        { name: 'donors', description: 'Donor profiles and donation history' },
        { name: 'receipts', description: 'Donation receipts by transaction hash' },
        { name: 'alerts', description: 'Recent GDACS disaster alerts' },
        { name: 'webhooks', description: 'Milestone release webhook subscriptions' },
        {
          name: 'events',
          description: 'Live stream of donations, releases, refunds and campaigns',
        },
      ],
    },
  });

  // Raw spec at a stable, conventional path for tools and integrators.
  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());

  // Interactive reference UI served at /docs
  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: { docExpansion: 'list', deepLinking: false },
  });

  // One stable URL shape for both storage drivers: proof URIs already written
  // on chain do not change when an operator moves files to S3 compatible storage.
  app.get('/uploads/*', { schema: { hide: true } }, async (req, reply) => {
    const key = (req.params as { '*': string })['*'];
    const object = await app.storage.get(key);
    if (!object) return notFound(reply, 'file');
    reply
      .header('content-type', object.contentType)
      .header('cache-control', 'public, max-age=31536000, immutable');
    // Images stay inline. Anything else, such as a PDF, downloads, so a document never
    // runs scripts or opens links on the API origin (#273).
    if (!object.contentType.startsWith('image/')) {
      reply.header('content-disposition', `attachment; filename="${safeDownloadName(key)}"`);
    }
    return reply.send(object.body);
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: 'validation_error',
        message: 'Request is invalid',
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        requestId: req.id,
      });
    }
    if (isConnectionError(err)) {
      app.log.error(err);
      return reply.code(503).header('Retry-After', DATABASE_RETRY_AFTER_SECONDS).send({
        error: 'unavailable',
        message: 'Database unavailable, try again later',
        requestId: req.id,
      });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) app.log.error(err);
    // @fastify/rate-limit throws a 429 from its onRequest hook. Give it the same
    // error envelope as every other client error, with a code clients can match on.
    if (status === 429) {
      return reply.code(429).send({
        error: 'rate_limited',
        message: (err as Error).message || 'Too many requests',
        requestId: req.id,
      });
    }
    return reply.code(status).send({
      error: status >= 500 ? 'internal_error' : 'request_error',
      message: status >= 500 ? 'Something went wrong' : (err as Error).message,
      requestId: req.id,
    });
  });

  // #10: consistent JSON 404 for unknown routes
  app.setNotFoundHandler((req, reply) => {
    return reply.code(404).send({
      error: 'not_found',
      message: 'Route not found',
      requestId: req.id,
    });
  });

  // Attach the request id to every response.
  app.addHook('onSend', (req, reply, _payload, done) => {
    if (!reply.hasHeader('x-request-id')) {
      reply.header('x-request-id', req.id);
    }
    done();
  });

  // #136: gzip text responses (JSON, CSV, HTML, JS) for clients that accept it. Uploaded
  // images and PDFs are already compressed and are left alone, as are small bodies.
  app.addHook('onSend', async (req, reply, payload) => {
    const type = String(reply.getHeader('content-type') ?? '');
    if (!COMPRESSIBLE_TYPES.test(type) || reply.hasHeader('content-encoding')) return payload;
    const vary = reply.getHeader('vary');
    reply.header('vary', vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding');
    if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) return payload;
    if (!(typeof payload === 'string' || Buffer.isBuffer(payload))) return payload;
    if (Buffer.byteLength(payload) < MIN_COMPRESS_BYTES) return payload;
    const body = await gzipAsync(payload);
    reply.header('content-encoding', 'gzip');
    reply.header('content-length', body.length);
    return body;
  });

  if (config.METRICS_ENABLED) registerMetrics(app);

  await app.register(metaRoutes);
  await app.register(campaignRoutes);
  await app.register(metadataRoutes);
  await app.register(proofRoutes);
  await app.register(coverRoutes);
  await app.register(releaseRoutes);
  await app.register(verifierRoutes);
  await app.register(donorRoutes);
  await app.register(receiptRoutes);
  await app.register(sponsorRoutes);
  await app.register(alertRoutes);
  await app.register(webhookRoutes);
  await app.register(eventRoutes);

  return app;
}
