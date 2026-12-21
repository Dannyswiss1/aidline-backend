# API reference

Base URL in development: `http://localhost:4000`

Responses are gzip compressed when the request sends `Accept-Encoding: gzip`, except small bodies and uploaded files.

Token amounts are returned as **strings** in the token's smallest unit (stroops for XLM, 7 decimals), because they can exceed what a JavaScript number holds safely. Timestamps are ISO 8601.

Errors share one shape:

```json
{
  "error": "validation_error",
  "message": "Request is invalid",
  "issues": [{ "path": "title", "message": "..." }]
}
```

If a request fails, see [Troubleshooting](#troubleshooting) for a code-by-code explanation of the cause and how to fix the request.

## Platform

### `GET /openapi.json`

Returns the OpenAPI 3.0 specification document describing every route in the API. Useful for generating client SDKs or importing into tools like Insomnia or Postman.

### `GET /docs`

Renders an interactive Swagger UI reference for the API. Navigate here in a browser to explore and try out every endpoint without any extra tooling.

### `GET /health`

Legacy combined status, kept for compatibility with existing monitors.

```json
{ "ok": true, "indexedLedger": 4993748, "latestLedger": 4993760, "lagLedgers": 12, "paused": false }
```

`latestLedger` is the most recent ledger seen from the network on the last sync. `lagLedgers` is the difference between `latestLedger` and `indexedLedger`. Both are `null` before the first sync completes. `paused` reflects the latest indexed contract pause event.

### `GET /live`

Liveness probe: `200 { "ok": true }` while the process is running. It does not touch the database, so a database outage does not restart a healthy process.

### `GET /ready`

Readiness probe for load balancers and orchestrators.

```json
{
  "ready": true,
  "checks": { "database": "ok", "indexer": "ok", "storage": "ok", "contract": "ok" }
}
```

Returns `503` when the database cannot be reached (`checks.database` is `unavailable`), when the configured contract is paused (`checks.contract` is `paused`), or when the indexer is enabled but has not written in the last 60 seconds (`checks.indexer` is `not_synced`, `stale` or `unavailable`). The contract check is `unavailable` if its state cannot be read. `checks.storage` is `unavailable` when the proof storage driver cannot be reached: an unreadable local upload directory, or an S3 endpoint that fails the signed read. Storage is checked whether or not the indexer is enabled. When the indexer is disabled (`INDEXER_ENABLED=false` or no `AIDLINE_CONTRACT_ID`), the indexer check is skipped.

### `GET /metrics`

Prometheus text format, for scraping by Prometheus, Grafana Agent or any compatible tool. Set `METRICS_ENABLED=false` to turn it off. When `METRICS_TOKEN` is set, send it as `Authorization: Bearer <token>`; without it, metrics remain publicly accessible. It is not part of the OpenAPI spec.

| Metric                                  | Type      | Labels                      | Meaning                                                                                           |
| --------------------------------------- | --------- | --------------------------- | ------------------------------------------------------------------------------------------------- |
| `aidline_http_requests_total`           | counter   | `method`, `route`, `status` | Requests handled. `route` is the pattern, such as `/campaigns/:id`; unknown paths are `unmatched` |
| `aidline_http_request_duration_seconds` | histogram | `method`, `route`           | Request duration                                                                                  |
| `aidline_indexed_ledger`                | gauge     |                             | Last ledger the indexer processed                                                                 |
| `aidline_latest_ledger`                 | gauge     |                             | Latest ledger seen from the network                                                               |
| `aidline_indexer_lag_ledgers`           | gauge     |                             | Ledgers between the network tip and the indexer. `0` means caught up                              |

Default Node.js process metrics (`process_*`, `nodejs_*`) are included. Scrapes of `/metrics` itself are not counted. The indexer gauges are absent until the first sync completes.

`/metrics` is unauthenticated and exposes operational data. In production, restrict it at your proxy or network layer.

### `GET /admin`

The contract admins the indexer has seen, as `admins` (current addresses), and `changes` (every recorded addition or removal with its ledger and transaction, oldest first).

### `GET /config`

Network details and indexed contract status: `network`, `networkPassphrase`, `rpcUrl`, `contractId`, `tokenId`, `paused`, `wasmHash` and `schemaVersion`. `wasmHash` and `schemaVersion` are `null` until their corresponding events have been indexed.

### `GET /tokens`

Returns `{ items }`, containing the currently allowed token contract addresses for the configured Aidline contract. Allow and remove events update this list; event history is retained by the indexer.

### `GET /stats`

```json
{
  "campaigns": 4,
  "activeCampaigns": 3,
  "totalDonated": "52000000000",
  "totalReleased": "18000000000",
  "totalRefunded": "0",
  "donors": 11,
  "verifiers": 2,
  "milestonesVerified": 5,
  "totalPledged": "90000000000",
  "totalMatched": "4000000000"
}
```

`totalPledged` is the sum of all pledge amounts indexed from the contract. `totalMatched` is the sum of sponsor pool matches. Money held in escrow is `totalDonated - totalReleased - totalRefunded`.

Responses are cached in memory for 10 seconds and carry `Cache-Control: public, max-age=10`. The `X-Cache` header is `MISS` on a fresh response and `HIT` when served from the cache. Indexer writes invalidate the cache immediately.

### `GET /stats/history`

Returns a time series of daily platform statistics snapshots for charting.

```json
{
  "items": [
    {
      "snapshotDate": "2026-10-08",
      "campaigns": 4,
      "activeCampaigns": 3,
      "totalDonated": "52000000000",
      "totalReleased": "18000000000",
      "totalRefunded": "0",
      "donors": 11,
      "verifiers": 2,
      "milestonesVerified": 5,
      "totalPledged": "90000000000",
      "totalMatched": "4000000000"
    }
  ]
}
```

Snapshots are taken once per UTC day. `snapshotDate` is the UTC date of the snapshot (YYYY-MM-DD). Results are ordered chronologically, oldest first. Metrics have the exact same definitions as the `/stats` endpoint. Snapshots taken before `totalPledged` and `totalMatched` were added report `"0"` for both.

## Campaigns

### `GET /campaigns`

Query: `q` (full text search), `kind` (`emergency` | `climate`), `status` (`active` | `completed` | `cancelled` | `expired`), `creator`, `verifier`, `matching` (`true` | `false`), `limit` (max 100), `offset`.

`matching=true` returns only campaigns with an active sponsor pool, so donors can find gifts that will be matched. A pool is active when its sponsor has not had the unused balance returned and the indexed matches have not used up the deposit. `matching=false` returns the campaigns without one. Leave it out to ignore pools. Any other value is a `400`. The contract only matches donations while a campaign is open, so combine it with `status=active` to list campaigns a donor can still give to and be matched. See `GET /campaigns/:id/sponsor-pool` for a pool's balances.

When `q` is provided, campaigns are full-text searched across their title, summary, location, and organizer. Results are ranked deterministically by relevance (matches in title rank higher than matches in summary, etc), followed by newest first. When `q` is absent, results are just newest first.

Returns `{ items, total }`. Each item:

```json
{
  "id": "0",
  "kind": "emergency",
  "status": "active",
  "creator": "G...",
  "beneficiary": "G...",
  "verifier": "G...",
  "goal": "2500000000",
  "minDonation": "1000000",
  "raised": "1200000000",
  "released": "1000000000",
  "milestones": ["1000000000", "1500000000"],
  "milestonesReleased": 1,
  "deadline": "2026-10-10T01:52:32.000Z",
  "metadataUri": "http://.../metadata/<id>",
  "createdAt": "...",
  "donorCount": 1,
  "refundCount": 0,
  "beneficiaries": [
    { "beneficiary": "G...", "share": "500000000" },
    { "beneficiary": "G...", "share": "500000000" }
  ],
  "metadata": {
    "title": "...",
    "summary": "...",
    "location": "...",
    "category": "flood",
    "imageUrl": null
  }
}
```

`expired` is computed: an active campaign whose deadline has passed. Donors can claim refunds from it.

`donorCount` is the number of distinct donors who gave to the campaign. `refundCount` is the number of distinct donors who have reclaimed a refund from it, so a client can show refund progress after a cancellation. Both are on the list and on `GET /campaigns/:id`.

### `GET /campaigns/:id`

The same fields, plus `metadata.description` and a milestone timeline:

```json
"milestones": [
  {
    "index": 0, "amount": "1000000000", "dueDate": null, "released": true,
    "fee": "10000000", "netAmount": "990000000",
    "releasedAt": "...", "txHash": "4c5d...",
    "proofUri": "http://.../proofs/<id>",
    "proof": { "id": "...", "note": "Delivered 40 water tanks", "files": [{ "name": "...", "type": "image/png", "size": 204800, "url": "..." }] }
  },
  { "index": 1, "amount": "1500000000", "dueDate": "2026-10-15T00:00:00.000Z", "released": false, "fee": null, "netAmount": null, "releasedAt": null, "txHash": null, "proofUri": null, "proof": null }
]
```

### `GET /campaigns/:id/donations`

Paginated `{ items: [{ donor, amount, txHash, createdAt }] }`, newest first.

### `GET /campaigns/:id/pledges`

Paginated `{ items: [{ pledgeId, donor, pledgedAmount, pulledAmount, status, skippedReason, updatedAt }] }`, most recently updated first. Query: `limit` (max 100, default 20), `offset`.

### `GET /campaigns/:id/proofs`

Proofs uploaded for the campaign's milestones, newest first within each milestone. Paginated with `limit` and `offset` like the other lists. Each item has `id`, `milestoneIndex`, `note`, `files` (same shape as `GET /proofs/:id`), `createdAt` and `usedByRelease`, which is `true` when a release has used the proof. Returns `{ "items": [...] }`, or `404 not_found` for an unknown campaign.

### `GET /campaigns/:id/refunds`

Returns paginated refunds for a campaign, newest first.

Query: `limit` (max 100, default 20), `offset`.

```json
{
  "items": [
    {
      "donor": "G...",
      "amount": "500000000",
      "txHash": "abc123...",
      "createdAt": "2026-10-01T12:00:00.000Z"
    }
  ]
}
```

| Status | body `error`       | Condition                          |
| ------ | ------------------ | ---------------------------------- |
| 404    | `not_found`        | Campaign id does not exist         |
| 400    | `validation_error` | Campaign id is not a valid integer |

### `GET /campaigns/:id/releases`

The milestone payouts for one campaign, newest first, without the rest of the campaign. Use it when you only need the payout history, for example to page through it. Each item has `index`, `amount`, `fee`, `netAmount`, `releasedAt`, `txHash`, `proofUri` and `proof` (the same shape as the milestone timeline in `GET /campaigns/:id`, or `null` when no proof is linked). `fee` and `netAmount` are exact stroop strings; `netAmount` is `amount - fee`. Releases indexed before fee data was available return `fee: "0"`.

Query: `limit` (max 100, default 20), `offset`. Releases that share a timestamp are ordered by event id so pages never repeat or skip an item.

```json
{
  "items": [
    {
      "index": 1,
      "amount": "300",
      "fee": "10",
      "netAmount": "290",
      "releasedAt": "2026-10-03T09:15:00.000Z",
      "txHash": "9f2e...",
      "proofUri": "http://.../proofs/<id>",
      "proof": { "id": "...", "note": "Delivered 40 water tanks", "files": [] }
    }
  ]
}
```

| Status | body `error`       | Condition                          |
| ------ | ------------------ | ---------------------------------- |
| 404    | `not_found`        | Campaign id does not exist         |
| 400    | `validation_error` | Campaign id is not a valid integer |

### `GET /campaigns/:id/verifier-history`

Verifier reassignments of one campaign, newest first, from the contract's `vf_reass` events. Each item has `oldVerifier`, `newVerifier`, `txHash`, `ledger` and `changedAt`. Query: `limit` (max 100, default 20), `offset`.

| Status | body `error`       | Condition                          |
| ------ | ------------------ | ---------------------------------- |
| 404    | `not_found`        | Campaign id does not exist         |
| 400    | `validation_error` | Campaign id is not a valid integer |

### `GET /campaigns/:id/slashed-bonds`

Verifier bonds slashed on one campaign, newest first, plus `recoveredTotal`, the sum of every slash on the campaign as an exact stroop string. Each item has `verifier`, `amount`, `txHash`, `ledger` and `slashedAt`. Query: `limit` (max 100, default 20), `offset`.

| Status | body `error`       | Condition                          |
| ------ | ------------------ | ---------------------------------- |
| 404    | `not_found`        | Campaign id does not exist         |
| 400    | `validation_error` | Campaign id is not a valid integer |

### `GET /campaigns/:id/storage-expiry`

An estimate of when the campaign's on-chain storage next expires, using the same math as the TTL keeper. Returns `campaignId`, `anchorLedger` (the last TTL extension, or the creation ledger), `campaignTtlLedgers`, `expirationLedger`, `currentLedger` and `ledgersRemaining` (both `null` before the indexer has seen a ledger) and `estimatedExpiresAt`, which assumes about 5 seconds per ledger. The contract is the authority; this is a guide.

| Status | body `error`       | Condition                          |
| ------ | ------------------ | ---------------------------------- |
| 404    | `not_found`        | Campaign id does not exist         |
| 400    | `validation_error` | Campaign id is not a valid integer |

### `GET /campaigns/:id/export.csv`

Returns a CSV file containing the complete financial activity for a campaign: donations, milestone releases, and refunds.

**Response headers**

| Header                | Value                                      |
| --------------------- | ------------------------------------------ |
| `Content-Type`        | `text/csv; charset=utf-8`                  |
| `Content-Disposition` | `attachment; filename="campaign-<id>.csv"` |

**CSV columns** (always in this order)

| Column           | Description                                                                             |
| ---------------- | --------------------------------------------------------------------------------------- |
| `type`           | `donation`, `release`, or `refund`                                                      |
| `createdAt`      | ISO 8601 timestamp from the on-chain ledger close time                                  |
| `campaignId`     | Numeric campaign identifier                                                             |
| `actor`          | Stellar address of the donor (donations and refunds); empty for releases                |
| `amount`         | Exact integer string in the token's smallest unit (stroops, 7 decimals). Never rounded. |
| `milestoneIndex` | Zero-based milestone index (releases only); empty for donations and refunds             |
| `txHash`         | Transaction hash on the Stellar network                                                 |
| `eventId`        | Soroban RPC event identifier (primary key of the history tables)                        |
| `proofUri`       | URI of the proof attached to a release (releases only); empty for donations and refunds |

**Ordering**: chronological by `createdAt` ascending, with `eventId` as the deterministic tie-breaker.

**Amounts**: stored as `NUMERIC(39,0)` and returned as exact integer strings. They never pass through a JavaScript number, so large i128 token values are preserved without rounding or scientific notation.

**Authentication**: none, follows the same open access model as all other read endpoints.

**Errors**

| Status | body `error`       | Condition                          |
| ------ | ------------------ | ---------------------------------- |
| 404    | `not_found`        | Campaign id does not exist         |
| 400    | `validation_error` | Campaign id is not a valid integer |

## Releases

### `GET /releases`

Recent milestone payouts across all campaigns, newest first. Each item has `campaignId`, `campaignTitle`, `location`, `kind`, `index`, `amount`, `fee`, `netAmount`, `releasedAt`, `txHash`, `verifier`, `verifierName`, `proofUri` and `proof`. Amounts, fees and net amounts are stroop strings; older releases without a decoded fee report `"0"`. Paginated with `limit` and `offset`.

Cached in memory for 10 seconds per `limit`/`offset` pair, with the same `Cache-Control` and `X-Cache` headers as `/stats`. Indexer writes invalidate the cache immediately.

Every response carries a strong `ETag` derived from the body. Send it back in `If-None-Match` and the API answers `304 Not Modified` with no body while the page is unchanged. A changed page gets a new tag and a full `200`.

## Metadata

### `POST /metadata`

Create the story for a campaign before calling `create_campaign` on chain.

| Field         | Rules                                              |
| ------------- | -------------------------------------------------- |
| `title`       | 5 to 120 chars                                     |
| `summary`     | 10 to 280 chars                                    |
| `description` | 20 to 10,000 chars                                 |
| `location`    | 2 to 120 chars                                     |
| `category`    | optional, one of the values from `GET /categories` |
| `imageUrl`    | optional URL                                       |
| `alertId`     | optional GDACS alert id from `GET /alerts`         |

Returns `201 { "id": "<uuid>", "uri": "http://.../metadata/<uuid>" }`. Pass `uri` as `metadata_uri` to the contract. When `alertId` is supplied, the metadata links the campaign to that existing alert; `GET /alerts` then lists the indexed campaign id in `campaignIds`. Metadata is immutable.

### Wallet signed writes

`POST /metadata` and `POST /proofs` require a SEP-53 style signature from a Stellar address. Sign a message with `Keypair.signMessage` (the SDK hashes `"Stellar Signed Message:\n" + message` with SHA-256 before signing) and send these headers:

| Header                | Value                                                            |
| --------------------- | ---------------------------------------------------------------- |
| `x-stellar-address`   | Signing `G...` address                                           |
| `x-stellar-signature` | Base64 encoded 64-byte signature                                 |
| `x-stellar-timestamp` | Unix milliseconds. Requests older than five minutes are rejected |
| `x-stellar-nonce`     | Random unique value (at least 8 chars), one use per signature    |
| `x-stellar-campaign`  | Campaign id, required for `/proofs` and bound into the message   |

The signed message is exactly:

```
Aidline signed request
purpose: metadata:create
address: <address>
timestamp: <timestamp>
nonce: <nonce>
```

For proofs use `purpose: proof:upload` and an extra final line `campaign: <campaignId>`. For webhook listing use `purpose: webhooks:list` and an extra final line `campaign: <campaignId>`. `signRequest` in `src/lib/auth.ts` shows the canonical construction; the same function is used in the tests. A captured signature cannot be replayed (nonce, stored in Postgres so it holds across restarts and instances) or reused on another route (purpose) or campaign (bound id). The frontend must add message signing to both upload flows.

### `GET /metadata/:id`

Returns the immutable metadata record, including `alertId` (a GDACS alert id or `null`).

### `GET /categories`

The campaign categories accepted by `POST /metadata`, for building a picker in the frontend.

```json
{
  "items": [
    "flood",
    "earthquake",
    "storm",
    "wildfire",
    "drought",
    "epidemic",
    "food_security",
    "shelter",
    "reforestation",
    "renewable_energy",
    "other"
  ]
}
```

Metadata stored before the list existed may hold other free text. `GET /metadata/:id` returns those values unchanged.

## Proofs

### `POST /proofs`

`multipart/form-data` with fields `campaignId`, `milestoneIndex`, `note` (10 to 2000 chars) and up to 5 `files` (JPEG, PNG, WebP or PDF, 5 MB each). Requires the wallet signature headers above, with `x-stellar-campaign` matching `campaignId`; the signer must be the campaign's verifier.

The bytes of each file are checked against its declared type: a file whose contents are not a real JPEG, PNG, WebP or PDF is rejected with `400 { "error": "invalid_file" }`. The stored extension always comes from the detected type, never the uploaded filename.

Returns `201 { "id", "uri", "files" }`. Each file has `name`, `type`, `size` (bytes, so a client can show the size before download), `url` and `sha256` (the lowercase hex SHA-256 of the original bytes). Pass `uri` as `proof_uri` to `approve_milestone`.

| Status | body `error`          | Condition                                                   |
| ------ | --------------------- | ----------------------------------------------------------- |
| 401    | `unauthorized`        | Missing, expired, invalid or replayed signature             |
| 403    | `forbidden`           | Signer is not the verifier, or campaign id mismatch         |
| 400    | `invalid_target`      | Campaign does not exist or has no such milestone            |
| 404    | `not_found`           | Campaign does not exist                                     |
| 409    | `proof_limit_reached` | The milestone already has `PROOFS_MAX_PER_MILESTONE` proofs |

### `GET /proofs/:id`

Returns the proof with its files. Each file carries `sha256`, the same value as on upload. Proofs uploaded before hashes were recorded have `sha256: null` until the one-off backfill has run (`npm run proofs:backfill-hashes`). Files that are no longer in storage stay `null`.

The same `sha256` appears on each file in `GET /releases` and in the `proof` of a campaign's milestone releases.

#### Checking a file against its hash

Download the file from its `url` and hash the bytes. The digest must equal `sha256` from the proof:

```sh
curl -s "$URL" | sha256sum            # Linux
curl -s "$URL" | shasum -a 256        # macOS
```

If the two values differ, the stored file is not the one the verifier uploaded.

## Covers

### `POST /covers`

Upload one campaign cover photo: a single JPEG, PNG or WebP image up to 5 MB. The bytes are
checked against the declared content type, so a file whose contents do not match is rejected.
The image is stored under `covers/` and a public URL is returned.

With `REQUIRE_SIGNED_WRITES` on, the request must carry a valid wallet signature
(`purpose: cover:upload`, see [Wallet signed writes](#wallet-signed-writes)).

Returns `201 { "id", "url", "file" }`. `file` has `name`, `type`, `size` (bytes), `url` and
`sha256`.

| Status | body `error`          | Condition                                               |
| ------ | --------------------- | ------------------------------------------------------- |
| 401    | `unauthorized`        | Missing, expired, invalid or replayed signature         |
| 400    | `invalid_file`        | Not a JPEG, PNG or WebP, or contents do not match type  |
| 413    | `file_too_large`      | Image is larger than 5 MB                               |

Rejected uploads leave no file behind.

## Verifiers

### `GET /verifiers`

Verifiers that are active on chain, with their profile when one exists.

### `GET /verifiers/:address`

Profile and on chain status for one address.

When the API has a contract configured (`AIDLINE_CONTRACT_ID`), the response also has `contractStats`, read from the contract's `verifier_stats`:

```json
{
  "contractStats": {
    "campaignsAssigned": 3,
    "milestonesApproved": 7,
    "campaignsCompleted": 1,
    "campaignsCancelled": 1,
    "totalSlashed": "0"
  }
}
```

These are the chain's own counts, so they stay right when the indexed history has had to recover from a gap. `totalSlashed` is an amount in stroops, as a string. Each address's statistics are cached for 30 seconds. If the contract read fails or takes longer than 3 seconds, `contractStats` is left out and the rest of the profile is returned as usual. An address with no history on chain has all zeros.

### `GET /verifiers/:address/campaigns`

Campaigns where this address is the verifier, newest first. Each item has `id`, `kind`, `status`, `creator`, `goal`, `raised`, `released`, `deadline`, `createdAt`, `milestoneCount`, `milestonesReleased`, `title`, `location` and `organizer`. `milestoneCount` is the total number of milestones and `milestonesReleased` is how many have been paid out, so a verifier's track record is visible without fetching each campaign detail. Amounts are strings. An unknown address returns an empty `items` array.

### `POST /verifiers/applications`

`{ address, orgName, website?, country, description }`. Stores a profile. The admin still has to call `add_verifier` on chain before the address shows up as active.

### `GET /verifiers/applications`

Admin review queue: applications that are not yet active on chain. Requires the wallet signature headers with `purpose: admin:verifier-applications`, signed by the address in `ADMIN_WALLET_ADDRESS`. Paginated with `limit` and `offset`. Returns `{ items, total }`. Without a configured admin address the endpoint returns `403`.

## Donors

### `GET /donors/:address`

```json
{
  "address": "G...",
  "totalDonated": "1200000000",
  "campaignsSupported": 1,
  "donations": [
    {
      "campaignId": "0",
      "campaignTitle": "...",
      "amount": "...",
      "txHash": "...",
      "createdAt": "..."
    }
  ],
  "refunds": []
}
```

### `GET /donors/:address/export.csv`

A CSV file of one donor's donations and refunds, oldest first. It uses the same quoting rules as the campaign export, so campaign titles containing commas or quotes stay in one cell.

| Header                | Value                                        |
| --------------------- | -------------------------------------------- |
| `Content-Type`        | `text/csv; charset=utf-8`                    |
| `Content-Disposition` | `attachment; filename="donor-<address>.csv"` |

**CSV columns** (always in this order): `type`, `createdAt`, `campaignId`, `campaignTitle`, `amount`, `txHash`.

`type` is `donation` or `refund`. `campaignTitle` is empty when the campaign has no metadata. A donor with no history gets the header row only.

**Errors**: `400 validation_error` when the address is not a valid Stellar account.

## Receipts

### `GET /receipts/:txHash`

Returns the donation behind a transaction hash, together with its campaign, for a
shareable receipt page. `txHash` must be a 64-character hex string; otherwise the
request is `400`. An unknown hash returns `404`.

```json
{
  "donation": {
    "donor": "G...",
    "amount": "500000000",
    "txHash": "abc123...",
    "createdAt": "2026-10-01T12:00:00.000Z"
  },
  "campaign": {
    "id": "0",
    "title": "Emergency flood relief",
    "status": "active",
    "goal": "2500000000",
    "raised": "1200000000",
    "released": "1000000000",
    "refunded": "0",
    "beneficiary": "G..."
  },
  "txHash": "abc123..."
}
```

`refunded` is the total amount refunded from the campaign so far. Amounts are stroop
strings; `title` is `null` when the campaign has no metadata.

| Status | body `error`       | Condition                          |
| ------ | ------------------ | ---------------------------------- |
| 400    | `validation_error` | `txHash` is not a 64-char hex string |
| 404    | `not_found`        | No donation with that hash         |

## Sponsors

### `GET /sponsors/:address`

Everything a sponsor has put into sponsor pools, per campaign. `deposited` is the sum of pool deposits, `matched` the sum of amounts matched from those pools, and `returned` the sum of deposits handed back. Amounts are numeric strings. `totals` adds the pools up. Unknown addresses return zero totals and an empty `pools` array.

## Events

### `GET /events`

A [Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html) stream of donations, milestone releases, refunds and campaign creations, sent as the indexer commits them. See [EVENTS_STREAM.md](EVENTS_STREAM.md) for browser and Node.js examples, resume behaviour and event shapes.

Query: `campaignId` (optional) limits the stream to one campaign.

```
id: 0000001234-0000000002
event: donation
data: {"campaignId":"0","actor":"G...","amount":"500","milestoneIndex":null,"txHash":"...","createdAt":"..."}
```

| Event              | `actor` | `amount` | `milestoneIndex` | `txHash` |
| ------------------ | ------- | -------- | ---------------- | -------- |
| `donation`         | donor   | yes      | `null`           | yes      |
| `refund`           | donor   | yes      | `null`           | yes      |
| `release`          | `null`  | yes      | index            | yes      |
| `campaign_created` | `null`  | `null`   | `null`           | `null`   |

**Resuming**: each message's `id` is the on-chain event id. A client that reconnects with the `Last-Event-ID` header first receives every matching event after that id, then live events. Browser `EventSource` does this automatically. Campaigns indexed before this feature shipped have no stored creation id, so their `campaign_created` events are not replayed.

**Heartbeats**: an idle connection receives a `: heartbeat` comment line every `STREAM_HEARTBEAT_MS` (default 15 seconds). A `retry: 5000` line is sent on connect.

**Limits**: at most `STREAM_MAX_CLIENTS` streams (default 100) are open at once. Above that the API answers `503` with `Retry-After: 5` and error `too_many_streams`. The stream closes cleanly when the server shuts down.

**Scope**: the stream is served by the same process that runs the indexer. Events the indexer parks while waiting for a campaign read are sent when that campaign resolves, and remain available to resumed clients from the database.

## Alerts

### `GET /alerts`

Recent GDACS disaster alerts, newest first. Query: `severity` (`orange` | `red`), `country` (case-insensitive exact match), `eventType` (exact match, such as `flood`), `limit` (max 100, default 20), `offset`. Returns `{ items }` with `id`, `eventType`, `severity`, `title`, `location`, `country`, `url`, `publishedAt`, `fetchedAt` and `campaignIds` (an empty array when no campaign is linked).

## Webhooks

Campaign organisers can subscribe a URL to donation, milestone release, cancellation and refund notifications. Delivery is enqueued in the indexer's transaction, so a replayed on-chain event produces at most one delivery per subscriber. A separate worker sends JSON POSTs and retries failures with capped exponential backoff; failures are logged and the last error is kept on the delivery record. See [WEBHOOKS.md](WEBHOOKS.md) for payload formats, retry schedule, timeout behaviour and receiver examples.

### `POST /campaigns/:id/webhooks`

Body `{ "url": "https://example.org/hook", "eventTypes": ["donation", "milestone_released", "cancellation", "refund"] }`. `eventTypes` is optional and defaults to `["milestone_released"]` for compatibility. Returns `201 { id, campaignId, url, createdAt, eventTypes, secret }`. `secret` is the key for the `x-aidline-signature` HMAC on every delivery, and is shown only in this response; see [WEBHOOKS.md](WEBHOOKS.md#verifying-signatures). `409 already_subscribed` when the same URL is already registered. Private hosts, in any spelling (numeric hosts such as `2130706433`, IPv4 mapped IPv6 such as `[::ffff:127.0.0.1]`), and embedded credentials are rejected unless `WEBHOOK_ALLOW_PRIVATE_URLS=true`. Deliveries never follow redirects; a `3xx` counts as a failed attempt.

### `GET /campaigns/:id/webhooks`

Returns `{ items: [{ id, campaignId, eventTypes, createdAt }] }`. URLs are never included in the response. Requires the wallet signature headers with `purpose: webhooks:list` and `x-stellar-campaign` matching the campaign id; the signer must be the campaign creator.

| Status | body `error`   | Condition                                                   |
| ------ | -------------- | ----------------------------------------------------------- |
| 401    | `unauthorized` | Missing, expired, invalid or replayed signature             |
| 403    | `forbidden`    | Signer is not the campaign creator, or campaign id mismatch |
| 404    | `not_found`    | Campaign does not exist                                     |

### `DELETE /webhooks/:id`

Unsubscribes and removes pending deliveries. Returns `204`.

### `GET /webhooks/:id/deliveries`

Returns `{ items: [...] }` with `status`, `attempts`, `nextAttemptAt`, `lastError`, `payload` and `createdAt`, for debugging a receiver. Requires the wallet signature headers with `purpose: webhooks:list` and `x-stellar-campaign` set to the subscription's campaign id; the signer must be the campaign creator.

| Status | body `error`   | Condition                                                   |
| ------ | -------------- | ----------------------------------------------------------- |
| 401    | `unauthorized` | Missing, expired, invalid or replayed signature             |
| 403    | `forbidden`    | Signer is not the campaign creator, or campaign id mismatch |
| 404    | `not_found`    | Subscription does not exist                                 |

The POST body for a delivery:

```json
{
  "event": "milestone_released",
  "eventId": "0000100-...",
  "campaignId": "0",
  "milestoneIndex": 0,
  "amount": "3000000000",
  "txHash": "abc123...",
  "releasedAt": "2026-11-20T09:00:00.000Z",
  "proof": { "uri": "http://.../proofs/<id>", "note": "...", "files": [] }
}
```

## Files

`GET /uploads/proofs/<proof id>/<file>` serves uploaded proof files. Compare a downloaded file with the `sha256` in its proof (see [Checking a file against its hash](#checking-a-file-against-its-hash)).

## Troubleshooting

Every error response has an `error` code and a human-readable `message`. `validation_error` also includes an `issues` array that pinpoints the offending fields. The codes you are most likely to hit as an integrator are below.

| Status | `error` code       | What causes it                                                                                                                                                                                                                                                                                                  | How to fix the request                                                                                                                                                                                                                                                                          |
| ------ | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `validation_error` | Request validation rejected a path parameter, query string or body. Common causes: a campaign id that is not an integer, `limit` above 100 or below 1, a negative `offset`, an invalid enum value (for example `kind=other`), a malformed Stellar address, or a missing or out-of-range field in a `POST` body. | Read `issues`: each entry has a `path` (the field, dot-separated for nested fields) and a `message` explaining the rule. Correct those fields and resend. For pagination keep `limit` between 1 and 100 and `offset` at 0 or greater. For addresses use a `G...` account id, not a contract id. |
| 404    | `not_found`        | Either the URL path does not match any route (the body message is `Route not found`), or the resource id does not exist (for example a campaign, metadata or proof id that was never created or has not been indexed yet).                                                                                      | Check the path and method against this reference. If the id is meant to exist, confirm it is correct and that the indexer has seen it (`GET /health` reports the indexed ledger). A brand-new campaign may take a ledger or two to appear.                                                      |
| 413    | `request_error`    | An upload to `POST /proofs` exceeded the multipart limits: a file larger than 5 MB or more than 5 files in one request. The `message` names the limit that was hit.                                                                                                                                             | Split the proof into at most 5 files, each 5 MB or smaller, and use JPEG, PNG, WebP or PDF. Compress images before uploading. Do not send the same files twice.                                                                                                                                 |
| 429    | `request_error`    | Rate limit exceeded: the API allows 300 requests per minute per client. The `message` reports when the limit resets, and a `Retry-After` header may be present.                                                                                                                                                 | Slow down and retry after the indicated interval. Cache `/config`, `/stats` and campaign lists instead of polling them rapidly, and back off with jitter rather than retrying immediately.                                                                                                      |

Two other codes can appear but are not request mistakes you can fix by editing the payload:

- `request_error` with any other 4xx status is a generic client error (the `message` explains it), for example a malformed request body that is not valid JSON.
- `internal_error` with status 500 means the server failed. The response message is deliberately generic; the cause is in the server logs. Retry with backoff and include the `X-Request-Id` response header when reporting it.

All responses carry an `X-Request-Id` header. Every error body also repeats that value as `requestId`, so you can read it from the body without inspecting headers. Include it with any bug report so a specific request can be traced in the logs.

## GET /campaigns/:id/sponsor-pool

Returns indexed sponsor-pool deposits, matches and returns for a campaign.
The campaign must exist (otherwise 404). The response includes `campaignId`,
`sponsor` (most recent deposit sponsor, or null), `sponsors` (all recorded
sponsors), `deposited`, `matched`, `returned`, `remaining`,
`deposits` (sponsor, amount, ratioBps, cap) and `matches` (eventId,
sponsor, donor, donationAmount, matchedAmount, txHash, createdAt).
All token amounts are decimal strings; no floating-point conversion occurs.

The `GET /health` response additionally includes `lastSyncedAt` (ISO 8601
or null), `secondsSinceSync` (integer or null) and `stale` (boolean,
true when no successful sync occurred in the last 60 seconds).
