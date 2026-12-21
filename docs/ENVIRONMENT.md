# Environment variables

All configuration comes from environment variables, parsed and validated with zod in [`src/config.ts`](../src/config.ts). An empty value is treated as unset, so the default applies. A bad value stops the server at startup with a message naming the variable.

Copy [`.env.example`](../.env.example) to `.env` for local development.

## Server

| Variable          | Default                 | Notes                                                                                                              |
| ----------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `NODE_ENV`        | `development`           | Set to `production` to require the contract and token ids at boot                                                  |
| `PORT`            | `4000`                  | Port the API listens on                                                                                            |
| `HOST`            | `0.0.0.0`               | Interface to bind                                                                                                  |
| `PUBLIC_BASE_URL` | `http://localhost:4000` | Public URL of this service. Used to build the metadata and proof URIs stored on chain. A trailing slash is removed |
| `CORS_ORIGINS`    | `http://localhost:3000` | Comma separated full origins, or `*` alone to allow every origin (warns in production)                             |
| `UPLOAD_DIR`      | `uploads`               | Directory for proof files                                                                                          |
| `METRICS_ENABLED` | `true`                  | Serve Prometheus metrics at `GET /metrics`                                                                         |
| `METRICS_TOKEN`   | empty                   | Optional bearer token required to access `GET /metrics` when set                                                   |

Each `CORS_ORIGINS` entry must be a full origin such as `https://app.example.org`, with no path or trailing slash. An invalid entry stops the server at startup.

## Database

| Variable                        | Default                                             | Notes                                                                                |
| ------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `DATABASE_URL`                  | `postgres://aidline:aidline@localhost:5433/aidline` | Postgres connection string                                                           |
| `DATABASE_STATEMENT_TIMEOUT_MS` | `5000`                                              | Milliseconds before a Postgres statement is cancelled. Minimum `0`                   |
| `DATABASE_POOL_MAX`             | `10`                                                | Maximum connections in the Postgres pool. Minimum `1`. Use lower on Neon/free plans. |

For a hosted provider such as Neon, append `?sslmode=require` to the connection string so `pg` uses TLS, and point it at a development-only database. Never point development or tests at the production database. `npm test` uses its own temporary Postgres and ignores this variable.

## Stellar and the contract

| Variable               | Default                               | Notes                                                                       |
| ---------------------- | ------------------------------------- | --------------------------------------------------------------------------- |
| `AIDLINE_NETWORK`      | `testnet`                             | `testnet`, `mainnet` or `futurenet`. Selects the network passphrase         |
| `AIDLINE_RPC_URL`      | `https://soroban-testnet.stellar.org` | Soroban RPC endpoint                                                        |
| `AIDLINE_CONTRACT_ID`  | empty                                 | Contract to index. The indexer is off when empty; required in production    |
| `AIDLINE_TOKEN_ID`     | empty                                 | Token the contract raises in. Required in production                        |
| `AIDLINE_CONTRACT_IDS` | empty                                 | Comma separated contract ids to index, in addition to `AIDLINE_CONTRACT_ID` |

## Admin and signed writes

| Variable                | Default | Notes                                                                                                 |
| ----------------------- | ------- | ----------------------------------------------------------------------------------------------------- |
| `ADMIN_WALLET_ADDRESS`  | empty   | Stellar `G...` address whose wallet must sign each admin request. Empty disables the admin endpoint   |
| `REQUIRE_SIGNED_WRITES` | `false` | Require a wallet signature on metadata and proof uploads. Leave off until the frontend signs requests |

## Indexer

| Variable               | Default           | Notes                                                     |
| ---------------------- | ----------------- | --------------------------------------------------------- |
| `INDEXER_ENABLED`      | `true`            | Set to `false` to run the API alone, for example in tests |
| `INDEXER_START_LEDGER` | latest minus 1000 | Where to start on a fresh database                        |
| `INDEXER_POLL_MS`      | `5000`            | Poll interval in milliseconds. Minimum `1000`             |

## Proof storage

| Variable                   | Default     | Notes                                                                               |
| -------------------------- | ----------- | ----------------------------------------------------------------------------------- |
| `STORAGE_DRIVER`           | `local`     | `local` writes under `UPLOAD_DIR`; `s3` uses any S3 compatible provider             |
| `S3_BUCKET`                | empty       | Required when the driver is `s3`                                                    |
| `S3_REGION`                | `us-east-1` | Signing region                                                                      |
| `S3_ENDPOINT`              | empty       | Custom endpoint URL, for example `http://minio:9000`. AWS is used when empty        |
| `S3_ACCESS_KEY_ID`         | empty       | Required when the driver is `s3`                                                    |
| `S3_SECRET_ACCESS_KEY`     | empty       | Required when the driver is `s3`                                                    |
| `S3_SESSION_TOKEN`         | empty       | Optional temporary credentials                                                      |
| `S3_FORCE_PATH_STYLE`      | `true`      | Path-style URLs (`/bucket/key`), supported by MinIO and most S3 compatible services |
| `PROOFS_MAX_PER_MILESTONE` | `10`        | Proofs accepted per campaign and milestone. Further `POST /proofs` requests get 409 |

Either driver serves files from `${PUBLIC_BASE_URL}/uploads/<key>`, so proof URIs written on chain remain valid after a migration. No npm dependency is added: requests are signed with AWS Signature V4 using `node:crypto`.

[STORAGE.md](STORAGE.md) explains what each driver needs, how requests are addressed, a worked Cloudflare R2 setup and how to move from local disk to a bucket.

## GDACS alerts

| Variable         | Default                             | Notes                                             |
| ---------------- | ----------------------------------- | ------------------------------------------------- |
| `GDACS_ENABLED`  | `true`                              | Set to `false` to skip the external feed entirely |
| `GDACS_FEED_URL` | `https://www.gdacs.org/xml/rss.xml` | RSS feed to poll                                  |
| `GDACS_POLL_MS`  | `300000`                            | Poll interval in milliseconds (minimum `60000`)   |

## Webhooks

| Variable                          | Default | Notes                                                                             |
| --------------------------------- | ------- | --------------------------------------------------------------------------------- |
| `WEBHOOK_POLL_MS`                 | `5000`  | How often due deliveries are sent                                                 |
| `WEBHOOK_MAX_ATTEMPTS`            | `5`     | Attempts before a delivery is marked failed                                       |
| `WEBHOOK_DELIVERY_RETENTION_DAYS` | `90`    | Days to retain delivery history; each subscription's latest result is always kept |
| `WEBHOOK_ALLOW_PRIVATE_URLS`      | `false` | Allow local/private receiver URLs. Only for development and tests                 |
| `WEBHOOK_MAX_PER_CAMPAIGN`        | `20`    | Maximum webhook subscriptions one campaign may hold. Extra subscribes get 422     |

## Event stream

| Variable              | Default | Notes                                                              |
| --------------------- | ------- | ------------------------------------------------------------------ |
| `STREAM_MAX_CLIENTS`  | `100`   | Open `GET /events` streams allowed at once. Extra requests get 503 |
| `STREAM_HEARTBEAT_MS` | `15000` | Heartbeat interval on idle `GET /events` streams (minimum 1000)    |

## TTL keeper

| Variable                         | Default    | Notes                                                                                                   |
| -------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------- |
| `AIDLINE_KEEPER_SECRET`          | empty      | Secret key of the funded account that signs TTL extension transactions. See [KEEPER.md](KEEPER.md)      |
| `CAMPAIGN_TTL_LEDGERS`           | `172800`   | Expected storage TTL the contract grants each campaign. Must match the value compiled into the contract |
| `KEEPER_TTL_THRESHOLD_LEDGERS`   | `7200`     | Ledgers before expiry at which the keeper starts extending (~10 hours at 5 s per ledger)                |
| `KEEPER_INTERVAL_MS`             | `3600000`  | How often the TTL sweep runs in milliseconds (minimum `60000`)                                          |
| `KEEPER_ALLOW_ADMIN_KEY`         | `false`    | Allow production startup when the keeper key is the contract admin (not recommended)                    |
| `KEEPER_MAX_CAMPAIGNS_PER_SWEEP` | `50`       | Most campaigns one sweep extends. The ones closest to expiry go first; the rest wait for the next sweep |
| `KEEPER_FEE_BUDGET_STROOPS`      | `10000000` | Most base fees, in stroops, one sweep may spend before it stops early                                   |

If `AIDLINE_KEEPER_SECRET` is empty, every extension attempt is logged as an error and no campaign TTLs are extended. See [KEEPER.md](KEEPER.md) for how to create and fund the keeper key.

## Why the `AIDLINE_` prefix

The Stellar CLI reads `STELLAR_*` variables from `.env`. Sharing those names would make CLI commands run from this folder fail, so Aidline settings use their own prefix.

## Secrets

The backend never moves funds, but the TTL keeper does sign a transaction, so `AIDLINE_KEEPER_SECRET` is a secret. Use a dedicated, minimally funded testnet account and keep it in the environment or a secret manager, never in the repo. `DATABASE_URL` is also a secret. Do not commit `.env`. The demo seeding script reads `SEED_ADMIN_SECRET` from the shell for a single run and never stores it.

## Signed writes

`REQUIRE_SIGNED_WRITES` (default `false`) makes the metadata and proof write routes reject requests that are not signed by a wallet. It protects a campaign's metadata and proof uploads from anyone who only knows its id. Routes that take a signature always check it, whatever the flag says. The flag only controls whether the metadata and proof writes require one.

| Variable                | Default | Notes                                                                 |
| ----------------------- | ------- | --------------------------------------------------------------------- |
| `REQUIRE_SIGNED_WRITES` | `false` | Require a wallet signature on metadata and proof writes               |
| `ADMIN_WALLET_ADDRESS`  | empty   | Admin wallet. It may also delete any campaign's webhook subscriptions |

Keep it `false` until the frontend signs its requests. Turning it on earlier blocks campaign creation and proof uploads. See the rollout order in [DEPLOYMENT.md](DEPLOYMENT.md#turning-on-signed-writes).

What a client sends, as headers:

| Header                | Value                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------- |
| `x-stellar-address`   | The signer's Stellar account address (`G...`)                                                           |
| `x-stellar-timestamp` | Current time in milliseconds since the epoch. Accepted within 5 minutes of server time                  |
| `x-stellar-nonce`     | A random string of 8 to 128 characters, used once per signer and purpose                                |
| `x-stellar-signature` | Base64 ed25519 signature, 64 bytes, over the message built by `buildSignedMessage` in `src/lib/auth.ts` |
| `x-stellar-campaign`  | The campaign id. Required on routes that act on a campaign, and included in the signed message          |

The signed message includes a purpose string, so a signature for one action cannot be replayed as another. Used nonces are stored in Postgres (`used_nonces`) for the same 5-minute window, so a signature cannot be replayed after a restart or against another instance.
