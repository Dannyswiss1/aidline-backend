# Architecture

```
            Soroban RPC                         Postgres
  ┌──────────────────────────┐        ┌──────────────────────────┐
  │ getEvents (cursor)       │──────▶ │ campaigns, donations,    │
  │ simulate get_campaign,   │        │ milestone_releases,      │
  │   verifier_stats         │        │ refunds, verifiers,      │
  │ send extend_campaign_ttl │        │ campaign_metadata,       │
  └──────────────────────────┘        │ proofs, indexer_state,   │
              ▲                       │ webhook_*, gdacs_alerts  │
              │ Indexer, TTL keeper   └────────────┬─────────────┘
                                                   │
  Frontend ──── REST API (Fastify) ────────────────┤
     ▲              │   │                          │
     │ GET /events  │   └── proof files ──▶ local disk or S3 bucket
     └── (SSE) ─────┘
                       webhook dispatcher ──▶ subscriber URLs
                       GDACS poller ◀── gdacs.org RSS feed
```

## Source layout

```
src/
  server.ts              starts the API, the indexer and the background jobs
  app.ts                 Fastify app, plugins, /uploads and error handling
  config.ts              environment parsing with zod
  db/                    pool, migrator and SQL migrations
  stellar/contract.ts    contract reads through simulation, and the keeper's TTL transaction
  stellar/events.ts      decodes raw RPC events into typed events
  indexer/indexer.ts     polling loop and transactional page processing
  indexer/store.ts       how each event is written to Postgres
  indexer/keeper.ts      TTL keeper: extends contract storage for long running campaigns
  indexer/stats.ts       daily stats snapshots
  jobs/gdacs.ts          GDACS disaster alert poller
  webhooks/deliveries.ts queues milestone release webhooks inside the indexer transaction
  webhooks/dispatcher.ts sends queued webhooks with retries
  lib/stream.ts          in-process hub behind the GET /events stream
  lib/auth.ts            wallet signed requests
  storage/index.ts       local and S3 compatible proof file drivers
  routes/                one file per resource
test/                    vitest suites against a throwaway Postgres
```

## Data model

Every table and column, the migrations that create them, and the code that writes and reads each table are described in [SCHEMA.md](SCHEMA.md).

## How the indexer stays correct

1. **Cursor based paging.** On a fresh database the indexer starts at `INDEXER_START_LEDGER` (clamped to the oldest ledger the RPC still keeps), then follows the cursor returned by `getEvents`.
2. **One transaction per page.** All rows for a page and the new cursor are committed together. If anything fails, nothing is written and the same page is retried on the next tick. No event is ever skipped.
3. **Idempotent writes.** History tables use the RPC event id as the primary key with `ON CONFLICT DO NOTHING`, so replaying a page is harmless.
4. **Chain state is copied, not computed.** For every campaign touched in a page, the indexer reads `get_campaign` from the contract and stores its totals. A missed or reordered event can never make `raised` or `released` drift from the contract.
5. **Unknown events are ignored.** New contract events do not crash older indexers.

## What runs in the process

`src/server.ts` starts everything in one Node process. Which parts run depends on the configuration:

| Part               | Starts when                                                                   | Interval                                       |
| ------------------ | ----------------------------------------------------------------------------- | ---------------------------------------------- |
| REST API           | always                                                                        | per request                                    |
| Indexer            | `INDEXER_ENABLED` is `true` (the default) and `AIDLINE_CONTRACT_ID` is set    | `INDEXER_POLL_MS` (5 s)                        |
| TTL keeper         | the indexer starts and `AIDLINE_KEEPER_SECRET` is a valid secret key          | at boot, then every `KEEPER_INTERVAL_MS` (1 h) |
| Webhook dispatcher | always                                                                        | at boot, then every `WEBHOOK_POLL_MS` (5 s)    |
| GDACS poller       | `GDACS_ENABLED` is `true` (the default)                                       | at boot, then every `GDACS_POLL_MS` (5 min)    |
| Daily stats        | always                                                                        | at boot, then every hour                       |
| Nonce pruner       | always                                                                        | at boot, then every 5 minutes                  |
| Event stream       | always, but live events only reach it in a process that also runs the indexer | as the indexer commits                         |

Every job runs on its own timer and catches its own errors, so one failing job never stops the API, the indexer or another job. On `SIGINT` or `SIGTERM` the process stops the indexer and the timers, ends open event streams, closes the server and then the database pool.

## Subsystems

### Webhooks

**What it does.** Sends a signed `POST` to each URL subscribed to a campaign when one of its selected events happens. Each request carries `x-aidline-signature`, an HMAC-SHA256 of the timestamp and body keyed with the subscription's secret (#235). Receivers and payloads are described in [WEBHOOKS.md](WEBHOOKS.md).

**When it runs.** In two steps. When the indexer writes a `milestone_released` event, `src/webhooks/deliveries.ts` queues one delivery per subscription inside the same transaction, so a delivery exists exactly when the release is committed. The dispatcher in `src/webhooks/dispatcher.ts` then runs on its own timer, every `WEBHOOK_POLL_MS`. Each tick claims up to 50 due deliveries with `FOR UPDATE SKIP LOCKED`, so two instances never claim the same row at once.

**What it writes.** `webhook_subscriptions` from the API (`POST /campaigns/:id/webhooks` and `DELETE /webhooks/:id`). `webhook_deliveries` from the indexer (new rows, unique per subscription and chain event) and from the dispatcher (`attempts`, `status`, `next_attempt_at` and `last_error`).

**How it fails.** A request times out after 5 seconds. Redirects are never followed, and a `3xx` is a failed attempt (#233). Any error or non 2xx response is retried with backoff that doubles from 1 second up to 5 minutes, and after `WEBHOOK_MAX_ATTEMPTS` the delivery is marked `failed` with its last error kept. The attempt is counted when the row is claimed, so if the process dies mid batch the row is retried about 5 minutes later. A receiver can therefore get the same delivery twice and should deduplicate on `eventId`. A replayed chain event never queues a second delivery. A dispatcher tick that fails is logged and the next tick tries again.

### Event stream

**What it does.** `GET /events` is a Server-Sent Events stream of donations, refunds, milestone releases and campaign creations, optionally for one `campaignId`. The format is described in [EVENTS_STREAM.md](EVENTS_STREAM.md).

**When it runs.** After the indexer commits a page, it hands the page's events to `EventStreamHub` in `src/lib/stream.ts`, which writes them to every open stream that matches. A client that reconnects with `Last-Event-ID` is first sent what it missed, read from Postgres in batches of 500, then the live events. Idle streams get a comment every `STREAM_HEARTBEAT_MS`.

**What it writes.** Nothing. It reads `donations`, `refunds`, `milestone_releases` and `campaigns` for the replay.

**How it fails.** The hub lives in memory in one process, with no broker. Only the process that runs the indexer publishes live events, so a separate API instance with `INDEXER_ENABLED=false` can replay history but never sends live events. Past `STREAM_MAX_CLIENTS` open streams, new requests get `503` with `Retry-After: 5`. If the replay query fails, that stream is closed and the client reconnects. An error while publishing is logged and never stops the indexer.

### Proof file storage

**What it does.** Stores the files uploaded with `POST /proofs`, through one of two drivers in `src/storage/index.ts`: `local` writes under `UPLOAD_DIR`, and `s3` writes to an Amazon S3 or S3 compatible bucket. Every file is served by the API at `<PUBLIC_BASE_URL>/uploads/<key>` with either driver, so switching drivers does not change proof URIs already on chain. The settings and a worked setup are in [STORAGE.md](STORAGE.md).

**When it runs.** Only during requests: writes and deletes during `POST /proofs`, reads during `GET /uploads/*`. The driver is created at startup but does not contact the disk or bucket until then.

**What it writes.** The file, and a PNG thumbnail for images when one can be made, at `proofs/<proof id>/…`. The `proofs` row is written last, after the files.

**How it fails.** If saving a file fails, the upload returns `500`, no `proofs` row is written, and files already saved for that upload are deleted. A missing file returns `404`, and any other read error a `500`. With `STORAGE_DRIVER=s3`, the server does not start unless the bucket and both keys are set. A wrong key, region or endpoint is only noticed on the first upload.

### TTL keeper

**What it does.** Soroban storage entries expire after a number of ledgers. The keeper in `src/indexer/keeper.ts` calls the contract's `extend_campaign_ttl` for campaigns that are getting close to expiry, so long running campaigns stay readable. Active campaigns are always included. Cancelled and expired campaigns are included only while they still have money left for donors to reclaim. Key setup and tuning are in [KEEPER.md](KEEPER.md).

**When it runs.** Only alongside the indexer, and only with a valid `AIDLINE_KEEPER_SECRET`. If the secret is missing the keeper is not started and a warning is logged at boot. It sweeps at boot and then every `KEEPER_INTERVAL_MS`. A campaign is due when `COALESCE(ttl_extended_ledger, created_ledger)` is at least `CAMPAIGN_TTL_LEDGERS - KEEPER_TTL_THRESHOLD_LEDGERS` ledgers behind the last ledger the indexer saw.

**What it writes.** On chain, one transaction per due campaign, signed by the keeper key and paid for by its account. In Postgres, `campaigns.ttl_extended_ledger`, set once the RPC accepts the transaction.

**How it fails.** Without an indexed ledger yet, the sweep is skipped with a warning. Each campaign is tried on its own: a failed simulation, an entry that has already expired and needs a restore, or a rejected submission is logged, and the sweep moves on to the next campaign. Such a campaign is still due, so the next sweep tries it again. The keeper records the extension when the RPC accepts the transaction and does not wait for it to land in a ledger. A transaction that later fails on chain is therefore not retried until the next window. An invalid secret is logged at boot and the keeper stays off.

### GDACS alerts

**What it does.** Polls the [GDACS](https://www.gdacs.org) RSS feed for orange and red disaster alerts, so organisers can see where an emergency campaign may be needed. They are served by `GET /alerts`.

**When it runs.** In `src/jobs/gdacs.ts`, at boot and then every `GDACS_POLL_MS`, unless `GDACS_ENABLED=false`. It runs whether or not the indexer does.

**What it writes.** New rows in `gdacs_alerts`. Each alert is keyed by the feed's `guid` (or a hash of its type and link), so repeated polls, or several instances polling, never store an alert twice. Green alerts are skipped.

**How it fails.** The request times out after 15 seconds. A failed request, a non 2xx response or a database error is logged, and the next tick tries again. A missing field in an item is stored as null instead of failing the poll. The feed is parsed with the standard library, so an unexpected format yields fewer alerts rather than an error.

### Signed requests

**What it does.** `src/lib/auth.ts` lets a client prove it controls a Stellar address. The client signs a short text with `Keypair.signMessage`: a purpose, its address, a millisecond timestamp, a nonce and, for campaign routes, the campaign id. It sends the signature and the inputs as `x-stellar-*` headers, and the API checks them with `Keypair.verifyMessage`. The header format is in [API.md](API.md#wallet-signed-writes).

**When it runs.** On each request to a route that needs it:

| Purpose                       | Routes                                                        | Required                                                                |
| ----------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `metadata:create`             | `POST /metadata`                                              | only with `REQUIRE_SIGNED_WRITES=true`                                  |
| `proof:upload`                | `POST /proofs`                                                | only with `REQUIRE_SIGNED_WRITES=true`. The signer must be the verifier |
| `admin:verifier-applications` | `GET /verifiers/applications`                                 | always. The signer must be `ADMIN_WALLET_ADDRESS`                       |
| `webhooks:list`               | `GET /campaigns/:id/webhooks`, `GET /webhooks/:id/deliveries` | always. The signer must be the campaign creator                         |

**What it writes.** One `used_nonces` row per accepted signature, keyed by purpose, address and nonce, kept until the signature's own 5 minute window closes. A timer deletes expired rows every 5 minutes.

**How it fails.** Missing or malformed headers, a timestamp more than 5 minutes from the server's clock, a bad signature or a reused nonce return `401`. A valid signature from the wrong wallet returns `403`. A nonce is only recorded after its signature checks out, so nobody can use up someone else's nonce. Nonces live in Postgres, so a captured signature cannot be replayed against another instance or after a restart (#236). One insert decides whether a nonce is new, so two concurrent uses of one signature cannot both succeed. If the database is down, signed routes fail with `503` like any other route.

## Linking off chain data

Metadata and proof URIs created by this API look like `<PUBLIC_BASE_URL>/metadata/<uuid>` and `<PUBLIC_BASE_URL>/proofs/<uuid>`. When the indexer sees such a URI on chain it links the row by id. URIs pointing elsewhere (for example IPFS) are stored as is.

## Amounts

Token amounts are `i128` on chain. They are stored as `NUMERIC(39,0)` and returned as strings. Type parsers in `db/pool.ts` make sure they never pass through a JavaScript number, including inside arrays.

## Design decisions

- **Polling, not streaming.** Soroban RPC has no push subscription. A 5 second poll matches ledger close time.
- **One driver interface for proof files.** Local disk is the default and simplest to run. S3 compatible storage is available for hosts without a persistent disk. Requests are signed with `node:crypto`, so no AWS SDK is needed.
- **Verifier status from chain only.** Applications store profiles, but only the on chain `verifier_updated` event can make a verifier active.
- **Wallet signatures instead of accounts.** There are no API users or passwords. Metadata and proofs are immutable and only matter once referenced on chain, which already takes a signed transaction, so signing these writes is optional and controlled by `REQUIRE_SIGNED_WRITES`.
- **Background work in the same process.** The indexer, keeper, dispatcher and pollers share the API's process and database pool. Each one runs on its own timer and catches its own errors.

## Roadmap

- IPFS storage for proofs and images
- Image upload for campaign covers
- Email notifications for donors when milestones are released
- ReliefWeb ingestion alongside GDACS to suggest emergency campaigns
