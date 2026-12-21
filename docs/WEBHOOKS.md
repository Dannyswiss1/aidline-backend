# Webhook receiver guide

Campaign organisers can subscribe an HTTPS endpoint to receive a `POST` request for selected campaign events. This guide covers subscription types, payloads, request headers, signatures, the retry schedule, timeouts, and how to write a minimal receiver.

## Overview

Webhooks are delivered by a background worker that runs inside the same process as the API. When the indexer commits an event it inserts one delivery row for each subscriber that selected that event type. Replayed events cannot enqueue a second delivery. The worker picks up due rows, sends the `POST`, and records the outcome. Slow or failing receivers never block the indexer or API requests.

## Subscribing

```http
POST /campaigns/:id/webhooks
Content-Type: application/json

{
  "url": "https://hooks.example.org/aidline/events",
  "eventTypes": ["donation", "milestone_released", "cancellation", "refund"]
}
```

Supported `eventTypes` are `donation`, `milestone_released`, `cancellation` and `refund`. Omitting the field preserves the previous behavior and subscribes to `milestone_released` only.

The URL must be `http` or `https`, must not contain embedded credentials (no `user:pass@`), and must not point at a private or loopback host. The host is checked again before every delivery: the platform resolves the name, and a delivery is refused if any address it returns is private, loopback, link local or a cloud metadata address. A failed check is recorded as the delivery's `lastError`. Every spelling of an address is caught, because the check works on the parsed address: numeric hosts such as `2130706433` or `0x7f.1` (both `127.0.0.1`), IPv4 mapped IPv6 such as `::ffff:127.0.0.1`, and IPv6 forms that carry an IPv4 address (NAT64 `64:ff9b::/96`, 6to4 `2002::/16`) are judged by the IPv4 address they reach.

Returns `201` with the subscription id and its signing `secret` (see [Verifying signatures](#verifying-signatures)). **The secret is shown only in this response.** Store it with your receiver. See [API.md](API.md#webhooks) for the full management endpoints (list, delete, inspect deliveries).

Only the campaign creator can subscribe (#251). Send the wallet signature headers (`x-stellar-address`, `x-stellar-timestamp`, `x-stellar-nonce`, `x-stellar-signature`, `x-stellar-campaign`), signed for purpose `webhooks:subscribe` and this campaign's id, from the creator's wallet. A missing or invalid signature returns `401`; a valid signature from any other wallet, or one for a different campaign, returns `403`.

## The request your endpoint receives

The dispatcher sends a `POST` with a JSON body and these headers:

| Header                | Value                                                                            |
| --------------------- | -------------------------------------------------------------------------------- |
| `Content-Type`        | `application/json`                                                               |
| `User-Agent`          | `aidline-webhook/1.0`                                                            |
| `X-Aidline-Event`     | The event type in the request body                                               |
| `X-Aidline-Timestamp` | Unix time in seconds when this attempt was sent                                  |
| `X-Aidline-Signature` | `sha256=` and the hex HMAC-SHA256 of `<timestamp>.<body>`, keyed with the secret |

The `X-Aidline-Event` value matches the payload's `event` field and can be used to route requests.

## Verifying signatures

Anyone who learns your URL can send it a request, so check every delivery before you trust it:

1. Read the raw request body as bytes, before any JSON parsing. Re-serialising parsed JSON can change it and break the signature.
2. Build the signed text: the `X-Aidline-Timestamp` value, a `.`, then the raw body.
3. Compute HMAC-SHA256 of that text with your subscription secret as the key (the whole string, `whsec_` included, as UTF-8). Hex encode it and prefix `sha256=`.
4. Compare it with `X-Aidline-Signature` using a constant-time comparison.
5. Reject the request if the timestamp is more than 5 minutes from your clock. Each retry is signed again with a fresh timestamp, so a genuine retry is never stale.

Because the timestamp is signed, rejecting old timestamps also rejects a captured delivery replayed later. Deduplicate on `eventId` as well (see [Deduplication](#deduplication)).

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function isGenuine(secret, timestamp, rawBody, signature) {
  if (!/^\d+$/.test(timestamp ?? '')) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = Buffer.from(
    `sha256=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`,
  );
  const actual = Buffer.from(signature ?? '');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
```

### Test vector

Check your implementation against this vector (ignore the timestamp age check when you do):

| Input     | Value                                                                               |
| --------- | ----------------------------------------------------------------------------------- |
| secret    | `whsec_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef`            |
| timestamp | `1767225600`                                                                        |
| body      | `{"event":"milestone_released","eventId":"0000000100-0000000001","campaignId":"7"}` |
| signature | `sha256=8500110a9b5e27eb278cea56c7999e6d47cf38efd80508d7a6dad40cb98e956f`           |

From a shell:

```sh
printf '%s' '1767225600.{"event":"milestone_released","eventId":"0000000100-0000000001","campaignId":"7"}' \
  | openssl dgst -sha256 -hmac 'whsec_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
```

The same vector is checked in `test/webhook-signature.test.ts`.

Subscriptions created before signing was added were given a secret nobody has seen. To verify their deliveries, delete the subscription and subscribe again to receive a secret.

## Payload

```json
{
  "event": "milestone_released",
  "eventId": "0000012345-0000000003",
  "campaignId": "7",
  "milestoneIndex": 0,
  "amount": "1000000000",
  "fee": "10000000",
  "netAmount": "990000000",
  "txHash": "a1b2c3d4...",
  "releasedAt": "2026-11-01T14:30:00.000Z",
  "proof": {
    "uri": "https://api.example.org/proofs/00000000-0000-4000-8000-000000000001",
    "id": "00000000-0000-4000-8000-000000000001",
    "note": "Delivered 40 water tanks to the relief site",
    "files": [
      {
        "name": "receipt.jpg",
        "type": "image/jpeg",
        "size": 204800,
        "url": "https://api.example.org/uploads/proofs/00000000-.../0.jpg"
      }
    ]
  }
}
```

| Field            | Type   | Description                                                                                     |
| ---------------- | ------ | ----------------------------------------------------------------------------------------------- |
| `event`          | string | `"milestone_released"` for this payload                                                         |
| `eventId`        | string | On-chain event id. Unique per delivery; use it to deduplicate                                   |
| `campaignId`     | string | Numeric campaign id as a decimal string                                                         |
| `milestoneIndex` | number | Zero-based index of the released milestone                                                      |
| `amount`         | string | Released amount in the token's smallest unit (stroops). Parse with `BigInt()`, not `Number`     |
| `fee`            | string | Release fee in stroops                                                                          |
| `netAmount`      | string | `amount - fee`, in stroops                                                                      |
| `txHash`         | string | Stellar transaction hash                                                                        |
| `releasedAt`     | string | ISO 8601 ledger close time                                                                      |
| `proof`          | object | Evidence attached by the verifier. `id`, `note` and `files` are `null` when no proof was linked |

`proof.files` is an array; each file has `name`, `type` (MIME), `size` (bytes) and `url`.

The other event payloads are:

| `event`        | Additional fields               |
| -------------- | ------------------------------- |
| `donation`     | `donor`, `amount`, `donatedAt`  |
| `cancellation` | `cancelledAt`                   |
| `refund`       | `donor`, `amount`, `refundedAt` |

Each also includes `eventId`, `campaignId` and `txHash`. Amounts are stroop strings.

## How to respond

Return any `2xx` status code. The dispatcher treats any response in the `200–299` range as success. Return the response as quickly as possible — the request times out after **5 seconds** (see below). If your handler needs longer, acknowledge immediately with `200` and process asynchronously.

A `4xx` or `5xx` response, a timeout, or a network error all count as failures and trigger a retry.

Redirects are **not followed**. A `3xx` response is recorded as a failed attempt, with an error such as `HTTP 302 redirect to https://... refused: webhooks do not follow redirects`, and retried like any other failure. If your endpoint moves, subscribe the new URL. Following redirects would let a receiver send the dispatcher to an address the URL check never saw.

## Timeouts

Each delivery attempt has a hard **5-second timeout**. If your endpoint does not respond within 5 seconds the attempt is aborted and treated as a failure. Spikes in your processing time can therefore cause retries even when your endpoint is healthy. Respond with `200` before doing any slow work.

## Retry schedule

Failures are retried with **capped exponential backoff**. With the default `WEBHOOK_MAX_ATTEMPTS=5`:

| Attempt | Delay before next attempt  |
| ------- | -------------------------- |
| 1       | 1 s                        |
| 2       | 2 s                        |
| 3       | 4 s                        |
| 4       | 8 s                        |
| 5       | terminal — marked `failed` |

The delay formula is `min(1000 × 2^(attempt−1), 300 000)` milliseconds, capped at 5 minutes. With the default of 5 attempts the maximum total wait before a delivery is abandoned is about 15 seconds. With a higher `WEBHOOK_MAX_ATTEMPTS` the cap of 5 minutes kicks in and each subsequent delay stays at 5 minutes.

The last error message is stored on the delivery record and visible at `GET /webhooks/:id/deliveries`. A delivery marked `failed` is not retried further.

## Deduplication

One on-chain milestone release produces exactly one delivery per subscriber, even if the indexer replays the same event. The `(subscription_id, event_id)` pair has a unique constraint in the database, so a replay inserts nothing new.

Your endpoint may still receive the same `eventId` more than once if the dispatcher sent the request but did not receive a `2xx` response (network error, timeout, `5xx` from your server). **Always deduplicate on `eventId`** before applying any side effects.

## Minimal receiver examples

### Node.js (built-in `node:http`)

```js
import { createServer } from 'node:http';
// isGenuine is the function from "Verifying signatures" above.

const SECRET = process.env.AIDLINE_WEBHOOK_SECRET; // from the subscribe response
const seen = new Set(); // use a persistent store in production

const server = createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }

  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const rawBody = Buffer.concat(chunks).toString();
    const h = req.headers;
    if (!isGenuine(SECRET, h['x-aidline-timestamp'], rawBody, h['x-aidline-signature'])) {
      res.writeHead(401).end();
      return;
    }
    // Acknowledge immediately — do slow work after sending the response.
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return; // malformed body; already responded 200 to stop retries
    }

    // Deduplicate by eventId.
    if (seen.has(payload.eventId)) return;
    seen.add(payload.eventId);

    const { campaignId, milestoneIndex, amount, proof } = payload;
    console.log(
      `Campaign ${campaignId}: milestone ${milestoneIndex} released`,
      `${BigInt(amount)} stroops`,
      proof?.note ?? '(no proof note)',
    );
  });
});

server.listen(3001, () => console.log('receiver on :3001'));
```

### Express

```js
import express from 'express';

// isGenuine is the function from "Verifying signatures" above.

const SECRET = process.env.AIDLINE_WEBHOOK_SECRET; // from the subscribe response
const app = express();
// Keep the raw body: the signature covers the exact bytes sent.
app.use(express.raw({ type: 'application/json' }));

const seen = new Set(); // use a persistent store in production

app.post('/hook', (req, res) => {
  const rawBody = req.body.toString('utf8');
  if (!isGenuine(SECRET, req.get('x-aidline-timestamp'), rawBody, req.get('x-aidline-signature'))) {
    return res.sendStatus(401);
  }
  // Respond immediately so the 5-second timeout is never an issue.
  res.sendStatus(200);

  const { eventId, campaignId, milestoneIndex, amount, proof } = JSON.parse(rawBody);

  if (seen.has(eventId)) return;
  seen.add(eventId);

  console.log(
    `Campaign ${campaignId}: milestone ${milestoneIndex} released`,
    `${BigInt(amount)} stroops`,
    proof?.note ?? '(no proof note)',
  );
});

app.listen(3001);
```

## Testing locally

The API rejects private and loopback URLs by default. To test against `localhost`, start the backend with `WEBHOOK_ALLOW_PRIVATE_URLS=true` in your `.env`. Remove that setting before deploying.

A quick end-to-end check:

1. Start a local receiver on any port (the Node.js example above works).
2. Subscribe it: `POST /campaigns/:id/webhooks` with `{ "url": "http://127.0.0.1:3001/hook" }`.
3. The dispatcher runs every `WEBHOOK_POLL_MS` (default 5 seconds). Inspect delivery status with `GET /webhooks/:subscriptionId/deliveries`.

## Delivery status reference

`GET /webhooks/:id/deliveries` returns the delivery history for a subscription. Each item has:

| Field           | Meaning                                                           |
| --------------- | ----------------------------------------------------------------- |
| `status`        | `pending`, `delivered`, or `failed`                               |
| `attempts`      | How many send attempts have been made                             |
| `nextAttemptAt` | When the next attempt is scheduled (`null` once terminal)         |
| `lastError`     | The last failure message (HTTP status or error string), or `null` |
| `payload`       | The exact JSON body that was (or will be) sent                    |
| `createdAt`     | When the delivery was first enqueued                              |

A delivery stuck in `pending` with a future `nextAttemptAt` is waiting for its next retry. A delivery in `failed` has exhausted all attempts; the `lastError` field shows why it stopped.
