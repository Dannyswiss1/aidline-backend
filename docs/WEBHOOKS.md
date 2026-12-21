# Webhook receiver guide

Campaign organisers can subscribe an HTTPS endpoint to receive a `POST` request for selected campaign events. This guide covers subscription types, payloads, request headers, the retry schedule, timeouts, and how to write a minimal receiver.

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

The URL must be `http` or `https`, must not contain embedded credentials (no `user:pass@`), and must not point at a private or loopback host. Returns `201` with the subscription id on success. See [API.md](API.md#webhooks) for the full management endpoints (list, delete, inspect deliveries).
The URL must be `http` or `https`, must not contain embedded credentials (no `user:pass@`), and must not point at a private or loopback host. The host is checked again before every delivery: the platform resolves the name, and a delivery is refused if any address it returns is private, loopback, link local or a cloud metadata address. A failed check is recorded as the delivery's `lastError`. Returns `201` with the subscription id on success. See [API.md](API.md#webhooks) for the full management endpoints (list, delete, inspect deliveries).

Only the campaign creator can subscribe (#251). Send the wallet signature headers (`x-stellar-address`, `x-stellar-timestamp`, `x-stellar-nonce`, `x-stellar-signature`, `x-stellar-campaign`), signed for purpose `webhooks:subscribe` and this campaign's id, from the creator's wallet. A missing or invalid signature returns `401`; a valid signature from any other wallet, or one for a different campaign, returns `403`.

## The request your endpoint receives

The dispatcher sends a `POST` with a JSON body and these fixed headers:

| Header            | Value                              |
| ----------------- | ---------------------------------- |
| `Content-Type`    | `application/json`                 |
| `User-Agent`      | `aidline-webhook/1.0`              |
| `X-Aidline-Event` | The event type in the request body |

The `X-Aidline-Event` value matches the payload's `event` field and can be used to route requests.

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

const seen = new Set(); // use a persistent store in production

const server = createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }

  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    // Acknowledge immediately — do slow work after sending the response.
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');

    let payload;
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString());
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

const app = express();
app.use(express.json());

const seen = new Set(); // use a persistent store in production

app.post('/hook', (req, res) => {
  // Respond immediately so the 5-second timeout is never an issue.
  res.sendStatus(200);

  const { eventId, campaignId, milestoneIndex, amount, proof } = req.body;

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
