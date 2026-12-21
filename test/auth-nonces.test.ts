import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { pruneExpiredNonces } from '../src/lib/auth.js';
import { adminKeypair, resetDb, setupApp, signRequest } from './helpers.js';

const PURPOSE = 'admin:verifier-applications';
const URL_ = '/verifiers/applications';

const first = await setupApp();

/** Builds a second, fully independent API: new module instances, new config and new pool. */
async function freshInstance() {
  vi.resetModules();
  const { buildApp } = await import('../src/app.js');
  const { createPool } = await import('../src/db/pool.js');
  const db = createPool(first.config.DATABASE_URL, { max: 2 });
  const app = await buildApp(first.config, db, { logger: false });
  return { app, db };
}

describe('signature nonces are kept in Postgres (#236)', () => {
  beforeEach(async () => {
    await resetDb(first.db);
  });

  afterAll(async () => {
    await first.app.close();
    await first.db.end();
  });

  it('refuses a replayed signature after a restart', async () => {
    const headers = signRequest(adminKeypair, PURPOSE);
    const before = await setupApp();
    expect((await before.app.inject({ url: URL_, headers })).statusCode).toBe(200);
    // Stop the process's API and pool, as a restart would.
    await before.app.close();
    await before.db.end();

    const after = await freshInstance();
    try {
      const replay = await after.app.inject({ url: URL_, headers });
      expect(replay.statusCode).toBe(401);
      expect(replay.json().message).toBe('Signature has already been used');
      // A fresh signature from the same wallet still works.
      const next = await after.app.inject({
        url: URL_,
        headers: signRequest(adminKeypair, PURPOSE),
      });
      expect(next.statusCode).toBe(200);
    } finally {
      await after.app.close();
      await after.db.end();
    }
  });

  it('refuses a signature already used on another running instance', async () => {
    const other = await freshInstance();
    try {
      const headers = signRequest(adminKeypair, PURPOSE);
      expect((await first.app.inject({ url: URL_, headers })).statusCode).toBe(200);
      expect((await other.app.inject({ url: URL_, headers })).statusCode).toBe(401);
    } finally {
      await other.app.close();
      await other.db.end();
    }
  });

  it('lets exactly one of two concurrent uses of a nonce through', async () => {
    const headers = signRequest(adminKeypair, PURPOSE);
    const codes = await Promise.all(
      Array.from({ length: 5 }, () => first.app.inject({ url: URL_, headers })),
    );
    expect(codes.map((r) => r.statusCode).sort()).toEqual([200, 401, 401, 401, 401]);
  });

  it('keeps a nonce until its signature would expire, then prunes it', async () => {
    const timestamp = Date.now();
    const headers = signRequest(adminKeypair, PURPOSE, { timestamp, nonce: 'nonce-expiry-1' });
    expect((await first.app.inject({ url: URL_, headers })).statusCode).toBe(200);

    const { rows } = await first.db.query<{ key: string; expires_at: Date }>(
      'SELECT key, expires_at FROM used_nonces',
    );
    expect(rows).toEqual([
      {
        key: `${PURPOSE}:${adminKeypair.publicKey()}:nonce-expiry-1`,
        expires_at: new Date(timestamp + 5 * 60 * 1000),
      },
    ]);

    // Nothing is pruned while the signature could still be accepted.
    expect(await pruneExpiredNonces(first.db, timestamp)).toBe(0);
    expect(await pruneExpiredNonces(first.db, timestamp + 5 * 60 * 1000)).toBe(1);
    expect((await first.db.query('SELECT 1 FROM used_nonces')).rowCount).toBe(0);
  });

  it('does not treat an expired row as used', async () => {
    const nonce = 'nonce-left-over';
    await first.db.query(
      `INSERT INTO used_nonces (key, expires_at) VALUES ($1, now() - interval '1 minute')`,
      [`${PURPOSE}:${adminKeypair.publicKey()}:${nonce}`],
    );
    const headers = signRequest(adminKeypair, PURPOSE, { nonce });
    expect((await first.app.inject({ url: URL_, headers })).statusCode).toBe(200);
    expect((await first.app.inject({ url: URL_, headers })).statusCode).toBe(401);
  });

  it('does not record a nonce for a bad signature', async () => {
    const headers = signRequest(adminKeypair, PURPOSE, { nonce: 'nonce-bad-signature' });
    const forged = {
      ...headers,
      'x-stellar-timestamp': String(Number(headers['x-stellar-timestamp']) + 1),
    };
    expect((await first.app.inject({ url: URL_, headers: forged })).statusCode).toBe(401);
    expect((await first.db.query('SELECT 1 FROM used_nonces')).rowCount).toBe(0);
    expect((await first.app.inject({ url: URL_, headers })).statusCode).toBe(200);
  });
});
