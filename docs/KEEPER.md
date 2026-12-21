# TTL keeper guide

Soroban contract entries expire after a fixed number of ledgers. The TTL keeper is a background job that watches active campaigns and calls `extend_campaign_ttl` on those approaching their expiry ledger. Without it, long-running campaigns eventually fall out of contract storage and cannot be accessed until an expensive restore operation.

## How it works

Each campaign has a `created_ledger` and a `ttl_extended_ledger` column. On every sweep the keeper reads the current ledger from `indexer_state`, then finds campaigns whose most recent anchor ledger (`COALESCE(ttl_extended_ledger, created_ledger)`) is old enough that the campaign could expire within the threshold window. Which campaigns qualify depends on their status:

- An active campaign that has not reached its deadline is always extended.
- A cancelled campaign, or an active campaign past its deadline (shown as `expired` by the API), is extended only while donors can still reclaim money. Its refundable balance is `raised - released - refunds`, the same escrow formula [API.md](API.md) gives for the platform totals. Once that balance reaches zero the keeper stops extending it, so its storage can expire.
- A completed campaign is never extended.

For each such campaign it submits a real on-chain transaction calling `extend_campaign_ttl`, then records the new anchor ledger so the campaign is not touched again until the next window opens.

Three settings control the cadence:

| Variable                       | Default   | Meaning                                                                                                                 |
| ------------------------------ | --------- | ----------------------------------------------------------------------------------------------------------------------- |
| `CAMPAIGN_TTL_LEDGERS`         | `172800`  | Expected storage TTL the contract grants each campaign. Must match the value compiled into the contract.                |
| `KEEPER_TTL_THRESHOLD_LEDGERS` | `7200`    | How many ledgers before expiry the keeper starts extending. At 5 s per ledger that is about 10 hours of advance notice. |
| `KEEPER_INTERVAL_MS`           | `3600000` | How often the sweep runs in milliseconds (default 1 hour).                                                              |

Ledgers close roughly every 5 seconds on Stellar mainnet and testnet. `172800` ledgers is about 10 days; `7200` ledgers is about 10 hours.

## Creating a keeper key

The keeper needs a dedicated key with a small XLM balance. Do not reuse the contract admin key or any user-facing key.

**Testnet** — use the Stellar CLI or Friendbot:

```sh
# Generate a new key and store it locally (testnet only)
stellar keys generate keeper --network testnet

# Fund it via Friendbot
stellar keys address keeper | xargs -I{} curl -s "https://friendbot.stellar.org?addr={}" | jq .

# Show the secret (copy this into AIDLINE_KEEPER_SECRET)
stellar keys show keeper
```

**Mainnet** — generate a fresh key with any wallet that lets you export the secret key. Send enough XLM to cover several months of fees (see the cost estimate below). Keep the seed phrase offline and in a password manager.

> Never commit the key, seed phrase, or `.env` file. See the [secrets note in ENVIRONMENT.md](ENVIRONMENT.md#secrets).

## Setting the secret

Add the key to the environment. The backend reads it from `AIDLINE_KEEPER_SECRET`.

For local development, add it to `.env`:

```
AIDLINE_KEEPER_SECRET=S...
```

For a hosted deployment (Render, Fly.io, etc.), set it as an environment secret in the platform dashboard. The variable is not in `render.yaml` because it must not be checked into source control.

If `AIDLINE_KEEPER_SECRET` is empty the keeper still runs but every extension attempt immediately throws `AIDLINE_KEEPER_SECRET is not configured` and the error is logged. No campaign TTLs are extended.

## Expected cost

Each `extend_campaign_ttl` transaction costs exactly one Stellar base fee: **100 stroops (0.00001 XLM)**. The keeper also pays the Soroban resource fee that the RPC simulation adds; for a simple TTL extension that is typically another few hundred stroops. In practice, budget **0.001 XLM per extension** to account for network congestion.

Cost depends entirely on how many active campaigns need extending, not on how often the keeper sweeps. If the platform has _N_ active campaigns each with a 10-day TTL and a 10-hour threshold, each campaign is extended roughly once every 10 days. That is at most N × 3 extensions per month.

A starting balance of **5–10 XLM** is comfortable for a testnet deployment with tens of campaigns. For a production deployment with hundreds of active campaigns, calculate:

```
monthly_cost ≈ active_campaigns × 3 × 0.001 XLM
```

Fund the key to cover at least three months at once so it does not run dry unnoticed.

## Failure modes

### Key not configured

```
keeper: failed to extend campaign TTL { err: Error: AIDLINE_KEEPER_SECRET is not configured }
```

Set `AIDLINE_KEEPER_SECRET` and restart the process. No campaign TTL was extended during the gap, so check whether any active campaigns have crossed their threshold and manually trigger a bump if needed (restart once with a funded key; the keeper runs immediately on startup).

### Insufficient balance

```
keeper: failed to extend campaign TTL { err: Error: extend_campaign_ttl was rejected: ERROR }
```

The transaction was submitted but the network rejected it. Check the keeper account balance with:

```sh
curl "https://horizon-testnet.stellar.org/accounts/<keeper G... address>"
```

Look for `"balance"` under the `XLM` entry in `balances`. If it is near zero, fund the account (Friendbot on testnet; send XLM from a funded wallet on mainnet). The next keeper sweep will retry; the keeper processes each campaign independently, so a failure on one does not stop the others.

### Entry already expired (restore needed)

```
keeper: failed to extend campaign TTL { err: Error: extend_campaign_ttl(42) needs a restore, entry has expired }
```

The campaign's storage entry has already expired. A TTL extension is no longer enough — a Soroban `restoreFootprint` transaction is required first. This is a signal that the keeper was not running (or not funded) for more than the full TTL window.

To recover:

1. Submit a `restoreFootprint` transaction for the campaign's contract entry. This requires a funded key and Soroban tooling (for example the Stellar CLI or a custom script using `@stellar/stellar-sdk`).
2. Once restored, the keeper can extend it normally on the next sweep.

Prevent this by keeping the keeper funded and by monitoring the `keeper: failed to extend campaign TTL` log line.

### Simulation error

```
keeper: failed to extend campaign TTL { err: Error: extend_campaign_ttl failed: ... }
```

The RPC simulation rejected the call. Causes include the RPC being temporarily unavailable, a contract invocation error, or a network mismatch. The keeper logs the error and continues with the remaining campaigns. The error resolves itself once the RPC recovers; if it persists, check `AIDLINE_RPC_URL` and `AIDLINE_NETWORK`.

### No indexed ledger yet

```
keeper: no indexed ledger yet, skipping TTL check
```

The indexer has not completed its first sync. This is normal immediately after startup. The keeper will proceed on the next interval once `indexer_state.latest_ledger` is populated.

### Sweep-level failure

```
keeper: TTL sweep failed { err: ... }
```

An unhandled error stopped the entire sweep before it could evaluate any campaigns. Likely causes are a database connectivity problem or a crash in the query. Check the database connection and the full error, fix the underlying cause, and the next scheduled sweep will retry.

## Monitoring

The keeper logs one line per extended campaign:

```
keeper: extended campaign TTL { campaignId: "42", ledger: 12345678 }
```

Silence is normal when no campaigns are near their threshold. Repeated `keeper: failed to extend campaign TTL` lines for the same campaign ID are a sign the account is underfunded or the entry has already expired.

There is no dedicated keeper metric yet. Watch the process logs and set up an alert on the `keeper: failed to extend campaign TTL` pattern to catch funding gaps early.

## Quick-reference checklist

- [ ] Generated a dedicated keeper key (not the admin or user key)
- [ ] Funded the key (Friendbot on testnet; real XLM on mainnet)
- [ ] Set `AIDLINE_KEEPER_SECRET` in the deployment environment
- [ ] `CAMPAIGN_TTL_LEDGERS` matches the value in the deployed contract
- [ ] Alerting set up on `keeper: failed to extend campaign TTL` log lines
