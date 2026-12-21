import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

import { describe, expect, it } from 'vitest';

import { createHttpSend } from '../src/webhooks/dispatcher.js';
import {
  generateWebhookSecret,
  signWebhook,
  verifyWebhookSignature,
} from '../src/webhooks/signature.js';

// The same vector is printed in docs/WEBHOOKS.md, so receivers can check their code against it.
// It was cross-checked with `openssl dgst -sha256 -hmac`.
const VECTOR = {
  secret: 'whsec_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  timestamp: 1767225600,
  body: '{"event":"milestone_released","eventId":"0000000100-0000000001","campaignId":"7"}',
  signature: 'sha256=8500110a9b5e27eb278cea56c7999e6d47cf38efd80508d7a6dad40cb98e956f',
};

describe('webhook signatures (#235)', () => {
  it('matches the documented test vector', () => {
    expect(signWebhook(VECTOR.secret, VECTOR.timestamp, VECTOR.body)).toBe(VECTOR.signature);
  });

  it('verifies a good signature and rejects a changed body, secret or stale timestamp', () => {
    const now = VECTOR.timestamp * 1000;
    const base = { ...VECTOR, timestamp: String(VECTOR.timestamp), now };
    expect(verifyWebhookSignature(base)).toBe(true);
    expect(verifyWebhookSignature({ ...base, body: base.body.replace('"7"', '"8"') })).toBe(false);
    expect(verifyWebhookSignature({ ...base, secret: generateWebhookSecret() })).toBe(false);
    expect(verifyWebhookSignature({ ...base, timestamp: String(VECTOR.timestamp + 1) })).toBe(
      false,
    );
    expect(verifyWebhookSignature({ ...base, now: now + 301_000 })).toBe(false);
    expect(verifyWebhookSignature({ ...base, timestamp: '1e9' })).toBe(false);
  });

  it('generates distinct secrets with 32 random bytes', () => {
    const a = generateWebhookSecret();
    expect(a).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(generateWebhookSecret()).not.toBe(a);
  });

  it('signs the exact body it sends, with the timestamp of the attempt', async () => {
    const received: { headers: IncomingHttpHeaders; body: string }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        received.push({ headers: req.headers, body: Buffer.concat(chunks).toString() });
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const send = createHttpSend({ allowPrivate: true, now: () => VECTOR.timestamp * 1000 });
      const payload = JSON.parse(VECTOR.body) as unknown;
      expect(await send(`http://127.0.0.1:${port}/hook`, payload, VECTOR.secret)).toMatchObject({
        ok: true,
      });
      const [delivery] = received;
      expect(delivery?.body).toBe(VECTOR.body);
      expect(delivery?.headers['x-aidline-timestamp']).toBe(String(VECTOR.timestamp));
      expect(delivery?.headers['x-aidline-signature']).toBe(VECTOR.signature);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
