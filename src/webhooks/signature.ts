import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Webhook payload signatures (#235). Each subscription has a secret, shown once when it is
 * created. Every delivery carries:
 *
 *   x-aidline-timestamp: <Unix seconds when this attempt was sent>
 *   x-aidline-signature: sha256=<hex HMAC-SHA256 of `${timestamp}.${body}`, keyed with the secret>
 *
 * The timestamp is part of the signed text, so a receiver that rejects old timestamps also
 * rejects a captured delivery replayed later. Receiver instructions are in docs/WEBHOOKS.md.
 */

export const SIGNATURE_HEADER = 'x-aidline-signature';
export const TIMESTAMP_HEADER = 'x-aidline-timestamp';

/** A new subscription secret: `whsec_` and 32 random bytes as hex. */
export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('hex')}`;
}

/** The `x-aidline-signature` value for one delivery. `body` must be the exact bytes sent. */
export function signWebhook(secret: string, timestamp: number, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/**
 * Reference check for receivers, also used by the tests: the signature must match and the
 * timestamp must be within `toleranceSeconds` of `now`.
 */
export function verifyWebhookSignature(input: {
  secret: string;
  timestamp: string;
  body: string;
  signature: string;
  toleranceSeconds?: number;
  now?: number;
}): boolean {
  const timestamp = Number(input.timestamp);
  if (!/^\d+$/.test(input.timestamp) || !Number.isSafeInteger(timestamp)) return false;
  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1000);
  if (Math.abs(nowSeconds - timestamp) > (input.toleranceSeconds ?? 300)) return false;
  const expected = Buffer.from(signWebhook(input.secret, timestamp, input.body));
  const actual = Buffer.from(input.signature);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
