# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `GET /campaigns/:id/releases`, the paged payout history of one campaign with proof, newest first (#141)
- Error bodies include `requestId`, the same value as the `X-Request-Id` header, so a failed request can be traced from the body (#140)
- `GET /campaigns/:id/refunds`, newest first (#1, @RaymondAbiola)
- Full text search with `?q=` across title, summary, location and organiser (#2, #26, @RaymondAbiola, @adetomiwa21)
- Indexer lag reported in `/health` (#3, @RaymondAbiola)
- OpenAPI spec at `/openapi.json` and interactive docs at `/docs` (#4, @RaymondAbiola)
- Sorting campaigns by newest, ending soon or most funded (#9, @oladayo2222)
- Consistent JSON 404s and an `X-Request-Id` header (#10, #11, @oladayo2222)
- `GET /verifiers/:address/campaigns` with milestone counts (#12, @oladayo2222)
- Docker Compose for Postgres, URI helper tests and database retry at boot (#13, #14, #15, @oladayo2222)
- Automatic recovery when the RPC cursor falls out of retention (#23, @adetomiwa21, @oladayo2222)
- CSV export for auditors at `/campaigns/:id/export.csv` (#24, @adetomiwa21)
- Daily stats snapshots at `/stats/history` (#25, @adetomiwa21)
- Prometheus metrics at `GET /metrics`: request counts and latency by route, indexer progress and lag (`METRICS_ENABLED`, on by default)
- Security headers on every response through `@fastify/helmet`, with cross-origin loading allowed so proof images still show in the frontend
- Tests for the config loader and request helpers, and `npm run test:coverage` with a minimum threshold enforced in CI
- Per-route rate limits for `POST /metadata`, `POST /proofs` and `POST /verifiers/applications`, returning `429` with the standard error shape
- Documented the API stability policy in `docs/API.md` and how to handle ephemeral proof storage in `docs/DEPLOYMENT.md`
- `proofUri` column in the campaign CSV export, filled for milestone releases (#133)
- `GET /donors/:address/export.csv` with a donor's donations and refunds (#134)
- `GET /events`, a Server-Sent Events stream of donations, releases, refunds and campaign creations, with `Last-Event-ID` resume, heartbeats and a connection limit (#138)
- Fixed campaign categories: `POST /metadata` accepts only the list returned by `GET /categories` (#139)
- Campaign routes describe their path parameters and query strings in `/openapi.json` (#129)
- A test fails when a route is added to or removed from the API without a matching entry in `docs/API.md` (#132)
- Proof files report their `size` in bytes, so clients can show it before download (#135)
- Text responses (JSON, CSV) are gzip compressed when the client sends `Accept-Encoding: gzip` (#136)
- `GET /verifiers/:address` includes `contractStats`, the verifier's track record from the contract's `verifier_stats`, cached for 30 seconds and left out when the read fails (#289)
- `GET /campaigns?matching=true` lists campaigns with an active sponsor pool, and `matching=false` those without (#290)
- `refundCount` on campaigns, the number of distinct donors who have reclaimed a refund, next to `donorCount` (#231)
- `/openapi.json` documents the parameters and responses of every route, including alerts, webhooks, events, categories, proofs, the donor CSV export and the newer campaign and verifier routes. A test fails when a route documents no response (#226)

### Fixed

- The indexer module and the proof upload route load again after a bad merge, and the test database reset truncates tables that reference each other
- Proof files are stored with an extension taken from their validated type instead of the uploaded filename. Before, a file named `x.html` sent as `image/png` was served as HTML from the API's origin
- Two parallel implementations of indexer recovery, stats history and search were merged into one each; a migration renumbered and duplicate tables dropped
- Stats history dates no longer shift by a day outside UTC
- A blank search is treated as no search, and refunds are ordered deterministically
- The TTL keeper keeps cancelled and expired campaigns alive only while donors can still reclaim money, and no longer extends completed ones (#240)
- Webhook deliveries resolve the receiver's host before every send and are refused when it points at a private, loopback, link local or metadata address, so a public name cannot reach internal services (#232)

## [0.1.0] - 2026-10-04

First public testnet release.

### Added

- Soroban event indexer with transactional cursor and replay safety
- Campaign, donation, release, refund and verifier tables in Postgres
- REST API: campaigns, campaign detail with milestone timeline, releases feed, donors, verifiers, stats, config
- Campaign metadata with organiser, and milestone proof uploads
- Verifier applications
- Demo seed script for testnet
- Embedded Postgres for local development, Dockerfile and Render blueprint
- Tests against a real throwaway Postgres, CI, API and architecture docs
