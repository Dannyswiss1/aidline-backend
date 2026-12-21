import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Keypair, type rpc } from '@stellar/stellar-sdk';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { Db } from '../src/db/pool.js';
import { Indexer, type EventSource } from '../src/indexer/indexer.js';
import type { ChainCampaign } from '../src/stellar/contract.js';
import {
  createHttpSend,
  processDueDeliveries,
  type SendResult,
} from '../src/webhooks/dispatcher.js';
import { pruneOldWebhookDeliveries } from '../src/webhooks/deliveries.js';
import { generateWebhookSecret, verifyWebhookSignature } from '../src/webhooks/signature.js';
import { chainCampaign, CONTRACT_ID, events, resetDb, setupApp, signRequest } from './helpers.js';

const { app, db } = (await setupApp()) as {
  app: Awaited<ReturnType<typeof buildApp>>;
  db: Db;
};

class FakeChain implements EventSource {
  pages: rpc.Api.EventResponse[][] = [];
  campaigns = new Map<bigint, ChainCampaign>();
  async getEvents() {
    return { events: this.pages.shift() ?? [], cursor: 'cursor', latestLedger: 500 } as never;
  }
  async getHealth() {
    return { oldestLedger: 50, latestLedger: 500 };
  }
  async getCampaign(id: bigint) {
    const campaign = this.campaigns.get(id);
    if (!campaign) throw new Error(`no campaign ${id}`);
    return campaign;
  }
}

async function seedCampaign(id = 7n, creator = Keypair.random()) {
  const campaign = chainCampaign({ id, creator: creator.publicKey() });
  await db.query(
    `INSERT INTO campaigns (id, creator, beneficiary, verifier, kind, metadata_uri, goal,
       deadline, milestones, status, created_ledger, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, to_timestamp($8), $9, $10, $11, now())
     ON CONFLICT (id) DO NOTHING`,
    [
      id.toString(),
      campaign.creator,
      campaign.beneficiary,
      campaign.verifier,
      campaign.kind,
      campaign.metadataUri,
      campaign.goal.toString(),
      campaign.deadline.toString(),
      campaign.milestones.map((m) => m.toString()),
      campaign.status,
      100,
    ],
  );
  return { campaign, creator };
}

async function indexRelease(
  campaign: ChainCampaign,
  release = events.released(
    campaign.id,
    0,
    300n,
    'http://api.test/proofs/00000000-0000-4000-8000-000000000001',
  ),
) {
  const chain = new FakeChain();
  chain.campaigns.set(campaign.id, campaign);
  chain.pages.push([release]);
  await new Indexer({
    db,
    source: chain,
    contract: chain,
    contractId: CONTRACT_ID,
    pollMs: 60_000,
    log: app.log,
  }).syncOnce();
}

const log = { info: () => {}, warn: () => {}, error: () => {} };

// Subscribing is rate limited per client (10 a minute). Each request gets its own test address so
// the suite, which shares one app, never runs into the limit.
let ipCounter = 0;
const nextIp = () => `198.51.100.${(ipCounter++ % 250) + 1}`;

describe('webhook subscriptions', () => {
  let creatorKeypair: Keypair;

  beforeEach(async () => {
    await resetDb(db);
    creatorKeypair = Keypair.random();
    await seedCampaign(7n, creatorKeypair);
  });

  afterAll(async () => {
    await app.close();
    await db.end();
  });

  it('subscribes, lists and unsubscribes, rejecting private and duplicate URLs', async () => {
    const created = await app.inject({
      method: 'POST',
      remoteAddress: nextIp(),
      url: '/campaigns/7/webhooks',
      headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '7' }),
      payload: { url: 'https://example.org/hook' },
    });
    expect(created.statusCode).toBe(201);
    const subscription = created.json();
    expect(subscription).toMatchObject({ campaignId: '7', url: 'https://example.org/hook' });

    expect(
      (
        await app.inject({
          method: 'POST',
          remoteAddress: nextIp(),
          url: '/campaigns/7/webhooks',
          headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '7' }),
          payload: { url: 'https://example.org/hook' },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'POST',
          remoteAddress: nextIp(),
          url: '/campaigns/7/webhooks',
          headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '7' }),
          payload: { url: 'http://127.0.0.1:8080/hook' },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          remoteAddress: nextIp(),
          url: '/campaigns/999/webhooks',
          headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '999' }),
          payload: { url: 'https://example.org/hook' },
        })
      ).statusCode,
    ).toBe(404);

    // The creator can list subscriptions; the URL must not appear in the response.
    const listHeaders = signRequest(creatorKeypair, 'webhooks:list', { campaignId: '7' });
    const list = (await app.inject({ url: '/campaigns/7/webhooks', headers: listHeaders })).json();
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).not.toHaveProperty('url');
    expect(list.items[0]).toMatchObject({ campaignId: '7' });

    const removed = await app.inject({
      method: 'DELETE',
      url: `/webhooks/${subscription.id}`,
      headers: signRequest(creatorKeypair, 'webhooks:delete', { campaignId: '7' }),
    });
    expect(removed.statusCode).toBe(204);

    const listHeaders2 = signRequest(creatorKeypair, 'webhooks:list', { campaignId: '7' });
    expect(
      (await app.inject({ url: '/campaigns/7/webhooks', headers: listHeaders2 })).json().items,
    ).toHaveLength(0);
  });

  it('rejects an unsigned request to list webhook subscriptions', async () => {
    const res = await app.inject({ url: '/campaigns/7/webhooks' });
    expect(res.statusCode).toBe(401);
  });

  it('rejects an unsigned request to subscribe a URL', async () => {
    const res = await app.inject({
      method: 'POST',
      remoteAddress: nextIp(),
      url: '/campaigns/7/webhooks',
      payload: { url: 'https://example.org/hook' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a stranger subscribing a URL to a campaign they do not own', async () => {
    const stranger = Keypair.random();
    const headers = signRequest(stranger, 'webhooks:subscribe', { campaignId: '7' });
    const res = await app.inject({
      method: 'POST',
      remoteAddress: nextIp(),
      url: '/campaigns/7/webhooks',
      headers,
      payload: { url: 'https://example.org/hook' },
    });
    expect(res.statusCode).toBe(403);
    const { rows } = await db.query('SELECT 1 FROM webhook_subscriptions');
    expect(rows).toHaveLength(0);
  });

  it('rejects the creator subscribing with a signature for a different campaign', async () => {
    const headers = signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '8' });
    const res = await app.inject({
      method: 'POST',
      remoteAddress: nextIp(),
      url: '/campaigns/7/webhooks',
      headers,
      payload: { url: 'https://example.org/hook' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('rejects a stranger listing webhook subscriptions', async () => {
    const stranger = Keypair.random();
    const headers = signRequest(stranger, 'webhooks:list', { campaignId: '7' });
    const res = await app.inject({ url: '/campaigns/7/webhooks', headers });
    expect(res.statusCode).toBe(403);
  });

  it('rejects a creator listing subscriptions for a different campaign', async () => {
    // creatorKeypair owns campaign 7; signing for campaign 8 should be rejected.
    const headers = signRequest(creatorKeypair, 'webhooks:list', { campaignId: '8' });
    const res = await app.inject({ url: '/campaigns/7/webhooks', headers });
    expect(res.statusCode).toBe(403);
  });

  it('enqueues exactly one delivery per release, even when the event is replayed', async () => {
    await app.inject({
      method: 'POST',
      remoteAddress: nextIp(),
      url: '/campaigns/7/webhooks',
      headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '7' }),
      payload: { url: 'https://example.org/hook' },
    });
    const campaign = chainCampaign({ id: 7n });
    const release = events.released(
      7n,
      0,
      300n,
      'http://api.test/proofs/00000000-0000-4000-8000-000000000001',
    );
    await indexRelease(campaign, release);
    await indexRelease(campaign, release);

    const { rows } = await db.query('SELECT payload, attempts, status FROM webhook_deliveries');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ attempts: 0, status: 'pending' });
    expect(rows[0].payload).toMatchObject({
      event: 'milestone_released',
      campaignId: '7',
      amount: '300',
      milestoneIndex: 0,
      txHash: release.txHash,
      proof: { uri: 'http://api.test/proofs/00000000-0000-4000-8000-000000000001' },
    });
  });

  it('queues only selected event types and defaults subscriptions to releases', async () => {
    const defaultSubscription = await app.inject({
      method: 'POST',
      remoteAddress: nextIp(),
      url: '/campaigns/7/webhooks',
      headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '7' }),
      payload: { url: 'https://example.org/releases-only' },
    });
    expect(defaultSubscription.statusCode).toBe(201);
    expect(defaultSubscription.json().eventTypes).toEqual(['milestone_released']);

    const allEvents = ['donation', 'milestone_released', 'cancellation', 'refund'];
    const selectedSubscription = await app.inject({
      method: 'POST',
      remoteAddress: nextIp(),
      url: '/campaigns/7/webhooks',
      headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '7' }),
      payload: { url: 'https://example.org/all-events', eventTypes: allEvents },
    });
    expect(selectedSubscription.statusCode).toBe(201);
    expect(selectedSubscription.json().eventTypes).toEqual(allEvents);

    const donor = creatorKeypair.publicKey();
    const chain = new FakeChain();
    const campaign = chainCampaign({ id: 7n, creator: donor });
    chain.campaigns.set(campaign.id, campaign);
    chain.pages.push([
      events.donated(7n, donor, 100n),
      events.released(7n, 0, 300n, 'ipfs://proof'),
      events.cancelled(7n),
      events.refunded(7n, donor, 50n),
    ]);
    await new Indexer({
      db,
      source: chain,
      contract: chain,
      contractId: CONTRACT_ID,
      pollMs: 60_000,
      log: app.log,
    }).syncOnce();

    const { rows } = await db.query(
      `SELECT s.url, d.payload
       FROM webhook_deliveries d
       JOIN webhook_subscriptions s ON s.id = d.subscription_id
       ORDER BY s.url, d.event_id`,
    );
    const selected = rows.filter((row) => row.url === 'https://example.org/all-events');
    const defaults = rows.filter((row) => row.url === 'https://example.org/releases-only');
    expect(selected.map((row) => row.payload.event).sort()).toEqual([...allEvents].sort());
    expect(defaults.map((row) => row.payload.event)).toEqual(['milestone_released']);
    expect(
      (
        await app.inject({
          url: '/campaigns/7/webhooks',
          headers: signRequest(creatorKeypair, 'webhooks:list', { campaignId: '7' }),
        })
      ).json().items,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ eventTypes: ['milestone_released'] }),
        expect.objectContaining({ eventTypes: allEvents }),
      ]),
    );
  });

  it('rejects unknown and duplicate webhook event types', async () => {
    for (const eventTypes of [['unknown'], ['donation', 'donation']]) {
      const res = await app.inject({
        method: 'POST',
        remoteAddress: nextIp(),
        url: '/campaigns/7/webhooks',
        headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '7' }),
        payload: { url: `https://example.org/${eventTypes.length}`, eventTypes },
      });
      expect(res.statusCode).toBe(400);
    }
  });

  it('prunes expired history but keeps each subscription latest result and pending deliveries', async () => {
    const subscriptionIds: string[] = [];
    for (const url of [
      'https://example.org/older-history',
      'https://example.org/latest-only',
      'https://example.org/pending-history',
    ]) {
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO webhook_subscriptions (id, campaign_id, url, secret)
         VALUES (gen_random_uuid(), 7, $1, 'whsec_test')
         RETURNING id`,
        [url],
      );
      subscriptionIds.push(rows[0]!.id);
    }

    await db.query(
      `INSERT INTO webhook_deliveries
         (id, subscription_id, event_id, campaign_id, payload, status, created_at)
       VALUES
         (gen_random_uuid(), $1, 'older', 7, '{}', 'delivered', now() - interval '120 days'),
         (gen_random_uuid(), $1, 'newer', 7, '{}', 'failed', now() - interval '100 days'),
         (gen_random_uuid(), $1, 'recent', 7, '{}', 'delivered', now() - interval '10 days'),
         (gen_random_uuid(), $2, 'latest-only', 7, '{}', 'failed', now() - interval '100 days'),
         (gen_random_uuid(), $3, 'pending-old', 7, '{}', 'pending', now() - interval '120 days'),
         (gen_random_uuid(), $3, 'completed-old', 7, '{}', 'delivered', now() - interval '130 days')`,
      subscriptionIds,
    );

    expect(await pruneOldWebhookDeliveries(db, 90)).toBe(3);
    const { rows } = await db.query<{ event_id: string; status: string }>(
      'SELECT event_id, status FROM webhook_deliveries ORDER BY event_id',
    );
    expect(rows).toEqual([
      { event_id: 'latest-only', status: 'failed' },
      { event_id: 'pending-old', status: 'pending' },
      { event_id: 'recent', status: 'delivered' },
    ]);
  });

  it('retries failures with backoff and logs the last error', async () => {
    await app.inject({
      method: 'POST',
      remoteAddress: nextIp(),
      url: '/campaigns/7/webhooks',
      headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '7' }),
      payload: { url: 'https://example.org/hook' },
    });
    await indexRelease(chainCampaign({ id: 7n }));

    const failing: SendResult = { ok: false, status: 500, error: 'HTTP 500' };
    const first = await processDueDeliveries(db, async () => failing, log, 3);
    expect(first).toMatchObject({ attempted: 1, delivered: 0, retried: 1, failed: 0 });

    let row = (await db.query('SELECT * FROM webhook_deliveries')).rows[0];
    expect(row).toMatchObject({ attempts: 1, status: 'pending', last_error: 'HTTP 500' });
    expect(new Date(row.next_attempt_at).getTime()).toBeGreaterThan(Date.now());

    // Nothing is due while the backoff is pending.
    expect((await processDueDeliveries(db, async () => failing, log, 3)).attempted).toBe(0);

    await db.query(
      "UPDATE webhook_deliveries SET next_attempt_at = now() WHERE status = 'pending'",
    );
    const second = await processDueDeliveries(db, async () => ({ ok: true, status: 200 }), log, 3);
    expect(second).toMatchObject({ attempted: 1, delivered: 1 });
    row = (await db.query('SELECT * FROM webhook_deliveries')).rows[0];
    expect(row).toMatchObject({ status: 'delivered', attempts: 2, last_error: null });
  });

  it('marks a delivery failed after the last attempt', async () => {
    await app.inject({
      method: 'POST',
      remoteAddress: nextIp(),
      url: '/campaigns/7/webhooks',
      headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '7' }),
      payload: { url: 'https://example.org/hook' },
    });
    await indexRelease(chainCampaign({ id: 7n, creator: creatorKeypair.publicKey() }));
    await processDueDeliveries(db, async () => ({ ok: false, error: 'down' }), log, 1);
    const row = (await db.query('SELECT status, attempts FROM webhook_deliveries')).rows[0];
    expect(row).toMatchObject({ status: 'failed', attempts: 1 });
    const subId = (await db.query('SELECT subscription_id FROM webhook_deliveries')).rows[0]
      .subscription_id as string;
    const deliveriesHeaders = signRequest(creatorKeypair, 'webhooks:list', { campaignId: '7' });
    expect(
      (
        await app.inject({
          url: `/webhooks/${subId}/deliveries`,
          headers: deliveriesHeaders,
        })
      ).json().items[0].lastError,
    ).toBe('down');
  });

  it('rejects an unsigned request to read delivery history', async () => {
    const sub = await app.inject({
      method: 'POST',
      remoteAddress: nextIp(),
      url: '/campaigns/7/webhooks',
      headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '7' }),
      payload: { url: 'https://example.org/hook' },
    });
    const { id } = sub.json() as { id: string };
    const res = await app.inject({ url: `/webhooks/${id}/deliveries` });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a stranger reading delivery history', async () => {
    const sub = await app.inject({
      method: 'POST',
      remoteAddress: nextIp(),
      url: '/campaigns/7/webhooks',
      headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '7' }),
      payload: { url: 'https://example.org/hook' },
    });
    const { id } = sub.json() as { id: string };
    const stranger = Keypair.random();
    const headers = signRequest(stranger, 'webhooks:list', { campaignId: '7' });
    const res = await app.inject({ url: `/webhooks/${id}/deliveries`, headers });
    expect(res.statusCode).toBe(403);
  });

  it('posts the payload to a fake local receiver when private URLs are allowed', async () => {
    const received: { body: string; event: string | string[] | undefined }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        received.push({
          body: Buffer.concat(chunks).toString(),
          event: req.headers['x-aidline-event'],
        });
        res.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    const localApp = await buildApp(
      loadConfig({
        WEBHOOK_ALLOW_PRIVATE_URLS: 'true',
        DATABASE_URL: app.config.DATABASE_URL,
        PUBLIC_BASE_URL: app.config.PUBLIC_BASE_URL,
        UPLOAD_DIR: app.config.UPLOAD_DIR,
      }),
      db,
      { logger: false },
    );
    try {
      const sub = await localApp.inject({
        method: 'POST',
        remoteAddress: nextIp(),
        url: '/campaigns/7/webhooks',
        headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '7' }),
        payload: { url: `http://127.0.0.1:${port}/hook` },
      });
      expect(sub.statusCode).toBe(201);
      await indexRelease(chainCampaign({ id: 7n }));
      const send = createHttpSend({ allowPrivate: true });
      const result = await processDueDeliveries(db, send, log, 3);
      expect(result.delivered).toBe(1);
      expect(received).toHaveLength(1);
      expect(JSON.parse(received[0]?.body ?? '{}')).toMatchObject({
        event: 'milestone_released',
        campaignId: '7',
      });
      expect(received[0]?.event).toBe('milestone_released');
      void sub;
    } finally {
      await localApp.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('sets x-aidline-event to the event type for every supported webhook', async () => {
    const received: string[] = [];
    const server = createServer((req, res) => {
      received.push(String(req.headers['x-aidline-event']));
      req.resume();
      res.writeHead(200).end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const send = createHttpSend({ allowPrivate: true });
      const eventTypes = ['donation', 'milestone_released', 'cancellation', 'refund'];
      for (const event of eventTypes) {
        expect(await send(`http://127.0.0.1:${port}/hook`, { event }, 'whsec_test')).toMatchObject({
          ok: true,
        });
      }
      expect(received).toEqual(eventTypes);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('doubles the retry delay after each failure and caps it at five minutes', async () => {
    await app.inject({
      method: 'POST',
      remoteAddress: nextIp(),
      url: '/campaigns/7/webhooks',
      headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '7' }),
      payload: { url: 'https://example.org/hook' },
    });
    await indexRelease(chainCampaign({ id: 7n }));

    const failing = async (): Promise<SendResult> => ({
      ok: false,
      status: 500,
      error: 'HTTP 500',
    });
    const msUntilNextAttempt = async () =>
      Number(
        (
          await db.query(
            'SELECT EXTRACT(EPOCH FROM (next_attempt_at - now())) * 1000 AS ms FROM webhook_deliveries',
          )
        ).rows[0]?.ms,
      );

    // Failures 1, 2 and 3 wait 1s, 2s and 4s. Allow a little slack for the time between writes.
    for (const expectedMs of [1000, 2000, 4000]) {
      await db.query(
        "UPDATE webhook_deliveries SET next_attempt_at = now() WHERE status = 'pending'",
      );
      await processDueDeliveries(db, failing, log, 20);
      const ms = await msUntilNextAttempt();
      expect(ms).toBeLessThanOrEqual(expectedMs);
      expect(ms).toBeGreaterThan(expectedMs - 500);
    }

    // The tenth attempt would wait 512s, so the delay is held at the five minute cap.
    await db.query('UPDATE webhook_deliveries SET attempts = 9, next_attempt_at = now()');
    await processDueDeliveries(db, failing, log, 20);
    const capped = await msUntilNextAttempt();
    expect(capped).toBeLessThanOrEqual(5 * 60_000);
    expect(capped).toBeGreaterThan(5 * 60_000 - 500);
  });

  it('lists only the deliveries of the subscription that was asked for', async () => {
    const first = (
      await app.inject({
        method: 'POST',
        remoteAddress: nextIp(),
        url: '/campaigns/7/webhooks',
        headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '7' }),
        payload: { url: 'https://example.org/one' },
      })
    ).json() as { id: string };
    const second = (
      await app.inject({
        method: 'POST',
        remoteAddress: nextIp(),
        url: '/campaigns/7/webhooks',
        headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '7' }),
        payload: { url: 'https://example.org/two' },
      })
    ).json() as { id: string };
    await indexRelease(chainCampaign({ id: 7n, creator: creatorKeypair.publicKey() }));

    type Item = { id: string; status: string; payload: { campaignId: string } };
    const listFor = async (id: string) =>
      (
        await app.inject({
          url: `/webhooks/${id}/deliveries`,
          headers: signRequest(creatorKeypair, 'webhooks:list', { campaignId: '7' }),
        })
      ).json().items as Item[];

    const firstItems = await listFor(first.id);
    const secondItems = await listFor(second.id);
    expect(firstItems).toHaveLength(1);
    expect(secondItems).toHaveLength(1);
    expect(firstItems[0]).toMatchObject({ status: 'pending', payload: { campaignId: '7' } });
    expect(firstItems[0]?.id).not.toBe(secondItems[0]?.id);
  });
  it('rejects subscriptions to other spellings of private addresses (#234)', async () => {
    for (const url of [
      'http://2130706433/hook',
      'http://0x7f.1/hook',
      'http://0/hook',
      'http://[::ffff:127.0.0.1]/hook',
      'http://[::ffff:a9fe:a9fe]/hook',
      'http://[64:ff9b::a00:1]/hook',
    ]) {
      const res = await app.inject({
        method: 'POST',
        remoteAddress: nextIp(),
        url: '/campaigns/7/webhooks',
        headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '7' }),
        payload: { url },
      });
      expect(res.statusCode, url).toBe(400);
    }
    expect((await db.query('SELECT 1 FROM webhook_subscriptions')).rowCount).toBe(0);
  });

  it('shows the signing secret once, and signs deliveries with it (#235)', async () => {
    const received: { body: string; timestamp: string; signature: string }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        received.push({
          body: Buffer.concat(chunks).toString(),
          timestamp: String(req.headers['x-aidline-timestamp']),
          signature: String(req.headers['x-aidline-signature']),
        });
        res.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const localApp = await buildApp(
      loadConfig({
        WEBHOOK_ALLOW_PRIVATE_URLS: 'true',
        DATABASE_URL: app.config.DATABASE_URL,
        PUBLIC_BASE_URL: app.config.PUBLIC_BASE_URL,
        UPLOAD_DIR: app.config.UPLOAD_DIR,
      }),
      db,
      { logger: false },
    );
    try {
      const created = await localApp.inject({
        method: 'POST',
        remoteAddress: nextIp(),
        url: '/campaigns/7/webhooks',
        headers: signRequest(creatorKeypair, 'webhooks:subscribe', { campaignId: '7' }),
        payload: { url: `http://127.0.0.1:${port}/hook` },
      });
      expect(created.statusCode).toBe(201);
      const { id, secret } = created.json() as { id: string; secret: string };
      expect(secret).toMatch(/^whsec_[0-9a-f]{64}$/);

      // It is never shown again.
      const list = await localApp.inject({
        url: '/campaigns/7/webhooks',
        headers: signRequest(creatorKeypair, 'webhooks:list', { campaignId: '7' }),
      });
      expect(list.body).not.toContain(secret);
      expect(list.json().items[0]).not.toHaveProperty('secret');

      await indexRelease(chainCampaign({ id: 7n }));
      const send = createHttpSend({ allowPrivate: true });
      expect((await processDueDeliveries(db, send, log, 3)).delivered).toBe(1);

      const history = await localApp.inject({
        url: `/webhooks/${id}/deliveries`,
        headers: signRequest(creatorKeypair, 'webhooks:list', { campaignId: '7' }),
      });
      expect(history.body).not.toContain(secret);

      const [delivery] = received;
      expect(delivery).toBeDefined();
      expect(verifyWebhookSignature({ secret, ...delivery! })).toBe(true);
      expect(verifyWebhookSignature({ secret: generateWebhookSecret(), ...delivery! })).toBe(false);
    } finally {
      await localApp.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('does not follow redirects and records them as failed attempts (#233)', async () => {
    let internalHits = 0;
    const internal = createServer((req, res) => {
      internalHits++;
      req.resume();
      res.writeHead(200).end('ok');
    });
    await new Promise<void>((resolve) => internal.listen(0, '127.0.0.1', resolve));
    const internalPort = (internal.address() as AddressInfo).port;
    const target = `http://127.0.0.1:${internalPort}/admin`;
    const redirecting = createServer((req, res) => {
      req.resume();
      res.writeHead(307, { location: target }).end();
    });
    await new Promise<void>((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
    const redirectPort = (redirecting.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${redirectPort}/hook`;

    try {
      // Private addresses are allowed here only so the test can use local servers. The
      // redirect must be refused on its own, whatever the destination check says.
      const send = createHttpSend({ allowPrivate: true });
      for (const status of [301, 302, 303, 307, 308]) {
        redirecting.removeAllListeners('request');
        redirecting.on('request', (req, res) => {
          req.resume();
          res.writeHead(status, { location: target }).end();
        });
        const result = await send(url, { event: 'milestone_released' }, 'whsec_test');
        expect(result).toEqual({
          ok: false,
          status,
          error: `HTTP ${status} redirect to ${target} refused: webhooks do not follow redirects`,
        });
      }
      expect(internalHits).toBe(0);

      await db.query(
        `INSERT INTO webhook_subscriptions (id, campaign_id, url, secret)
         VALUES (gen_random_uuid(), 7, $1, 'whsec_test')`,
        [url],
      );
      await indexRelease(chainCampaign({ id: 7n }));
      expect(await processDueDeliveries(db, send, log, 3)).toMatchObject({ retried: 1 });
      const { rows } = await db.query('SELECT status, last_error FROM webhook_deliveries');
      expect(rows[0]).toMatchObject({ status: 'pending' });
      expect(rows[0].last_error).toContain('redirect');
      expect(internalHits).toBe(0);
    } finally {
      await new Promise<void>((resolve) => internal.close(() => resolve()));
      await new Promise<void>((resolve) => redirecting.close(() => resolve()));
    }
  });
});
