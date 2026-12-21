import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Address, Keypair, nativeToScVal, rpc, xdr } from '@stellar/stellar-sdk';

import { buildApp, type AppServices } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { createPool, type Db } from '../src/db/pool.js';
import { signRequest } from '../src/lib/auth.js';
import type { ChainCampaign } from '../src/stellar/contract.js';
import { TEST_DB_PORT } from './global-setup.js';

export const CONTRACT_ID = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

/** Ephemeral testnet keypairs: generated at runtime, never committed. */
export const adminKeypair = Keypair.random();
export const uploaderKeypair = Keypair.random();

export { signRequest };

export async function setupApp(env: Record<string, string> = {}, services: AppServices = {}) {
  const config = loadConfig({
    ...env,
    DATABASE_URL: `postgres://aidline:aidline@localhost:${TEST_DB_PORT}/aidline_test`,
    PUBLIC_BASE_URL: 'http://api.test',
    AIDLINE_CONTRACT_ID: CONTRACT_ID,
    ADMIN_WALLET_ADDRESS: adminKeypair.publicKey(),
    UPLOAD_DIR: mkdtempSync(join(tmpdir(), 'aidline-uploads-')),
  });
  const db = createPool(config.DATABASE_URL, { max: config.DATABASE_POOL_MAX });
  await migrate(db, () => {});
  await resetDb(db);
  const app = await buildApp(config, db, { logger: false }, services);
  return { app, db, config };
}

export async function resetDb(db: Db) {
  await db.query(`TRUNCATE pending_campaign_events, campaign_refresh_queue, contract_tokens, contract_state, donations, refunds, milestone_releases, proofs, campaigns,
    campaign_metadata, verifiers, indexer_state, indexed_events, admin_changes, daily_stats_snapshots,
    webhook_deliveries, webhook_subscriptions, gdacs_alerts, used_nonces,
    milestone_challenge_state, milestone_approvals, milestone_rejections, milestone_claims, milestone_payments CASCADE`);
}

export const account = () => Keypair.random().publicKey();

/** Campaign 0 with two milestones, the target the proof upload tests use. */
export async function seedCampaign(db: Db, verifier = account()) {
  await db.query(
    `INSERT INTO campaigns
       (id, creator, beneficiary, verifier, kind, metadata_uri, goal, deadline,
        milestones, status, created_ledger, created_at)
     VALUES ('0', $1, $1, $2, 'emergency', 'ipfs://x', '1000', now(), '{500,500}', 'active', 1, now())
     ON CONFLICT (id) DO NOTHING`,
    [account(), verifier],
  );
}

/** Minimal real magic bytes, enough for the upload validator to accept a file. */
export const MAGIC = {
  'image/jpeg': Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  'image/png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  'image/webp': Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.from([0x24, 0x00, 0x00, 0x00]),
    Buffer.from('WEBP'),
  ]),
  'application/pdf': Buffer.from('%PDF-1.7\n'),
} as const;

type MultipartPart =
  | { name: string; value: string }
  | { name: string; filename: string; contentType: string; content: Buffer };

/** Builds a multipart body as a Buffer so binary file bytes survive unchanged. */
export function multipartBody(parts: MultipartPart[], boundary = '----aidline') {
  const chunks = parts.flatMap((part) => {
    if (!('content' in part)) {
      return [
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"\r\n\r\n`),
        Buffer.from(part.value),
        Buffer.from('\r\n'),
      ];
    }
    return [
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"; ` +
          `filename="${part.filename}"\r\nContent-Type: ${part.contentType}\r\n\r\n`,
      ),
      part.content,
      Buffer.from('\r\n'),
    ];
  });
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

export function chainCampaign(overrides: Partial<ChainCampaign> = {}): ChainCampaign {
  return {
    id: 0n,
    creator: account(),
    beneficiary: account(),
    verifier: account(),
    kind: 'emergency',
    metadataUri: 'ipfs://example',
    goal: 1000n,
    minDonation: null,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 30 * 86400),
    milestones: [300n, 300n, 400n],
    milestonesReleased: 0,
    raised: 0n,
    released: 0n,
    status: 'active',
    ...overrides,
  };
}

// Builders for raw RPC events, shaped exactly like soroban-rpc returns them.

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const u64 = (n: bigint) => nativeToScVal(n, { type: 'u64' });
const addr = (a: string) => Address.fromString(a).toScVal();
const dataMap = (entries: [string, xdr.ScVal][]) =>
  xdr.ScVal.scvMap(entries.map(([k, v]) => new xdr.ScMapEntry({ key: sym(k), val: v })));

let seq = 0;
function rawEvent(topic: xdr.ScVal[], value: xdr.ScVal, ledger = 100): rpc.Api.EventResponse {
  seq += 1;
  return {
    id: `0000000${ledger}-${String(seq).padStart(10, '0')}`,
    type: 'contract',
    ledger,
    ledgerClosedAt: new Date().toISOString(),
    transactionIndex: 1,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    txHash: `tx${seq}`.padEnd(64, '0'),
    contractId: CONTRACT_ID,
    topic,
    value,
  } as unknown as rpc.Api.EventResponse;
}

export const events = {
  created: (id: bigint, creator: string, minDonation = 0n) =>
    rawEvent(
      [sym('created'), u64(id)],
      xdr.ScVal.scvVec([
        addr(creator),
        addr(creator),
        addr(creator),
        xdr.ScVal.scvVec([sym('Emergency')]),
        nativeToScVal(1000n, { type: 'i128' }),
        u64(1n),
        nativeToScVal(minDonation, { type: 'i128' }),
      ]),
    ),
  donated: (id: bigint, donor: string, amount: bigint) =>
    rawEvent([sym('donated'), u64(id), addr(donor)], nativeToScVal(amount, { type: 'i128' })),
  released: (id: bigint, index: number, amount: bigint, proofUri: string, fee = 0n) =>
    rawEvent(
      [sym('released'), u64(id), nativeToScVal(index, { type: 'u32' })],
      xdr.ScVal.scvVec([
        nativeToScVal(amount, { type: 'i128' }),
        nativeToScVal(fee, { type: 'i128' }),
        nativeToScVal(amount - fee, { type: 'i128' }),
        nativeToScVal(proofUri, { type: 'string' }),
        nativeToScVal(amount, { type: 'i128' }),
        xdr.ScVal.scvBool(false),
      ]),
    ),
  releasedLegacy: (id: bigint, index: number, amount: bigint, proofUri: string) =>
    rawEvent(
      [sym('released'), u64(id), nativeToScVal(index, { type: 'u32' })],
      xdr.ScVal.scvVec([
        nativeToScVal(amount, { type: 'i128' }),
        nativeToScVal(proofUri, { type: 'string' }),
      ]),
    ),
  cancelled: (id: bigint) => rawEvent([sym('canceled'), u64(id)], xdr.ScVal.scvVec([])),
  refunded: (id: bigint, donor: string, amount: bigint) =>
    rawEvent(
      [sym('refunded'), u64(id), addr(donor)],
      dataMap([['amount', nativeToScVal(amount, { type: 'i128' })]]),
    ),
  reassigned: (id: bigint, oldVerifier: string, newVerifier: string) =>
    rawEvent([sym('vf_reass'), u64(id)], xdr.ScVal.scvVec([addr(oldVerifier), addr(newVerifier)])),
  verifier: (verifier: string, active: boolean) =>
    rawEvent([sym('verifier'), addr(verifier)], xdr.ScVal.scvBool(active)),
  tokenAllowlistUpdated: (token: string, allowed: boolean) =>
    rawEvent([sym('tok_allow'), addr(token)], xdr.ScVal.scvBool(allowed)),
  paused: () => rawEvent([sym('paused'), addr(account())], xdr.ScVal.scvVec([])),
  unpaused: () => rawEvent([sym('unpaused'), addr(account())], xdr.ScVal.scvVec([])),
  upgraded: (hash: string) =>
    rawEvent([sym('upgraded')], xdr.ScVal.scvBytes(Buffer.from(hash, 'hex'))),
  migrated: (from: number, to: number) =>
    rawEvent(
      [sym('migrated')],
      xdr.ScVal.scvVec([nativeToScVal(from, { type: 'u32' }), nativeToScVal(to, { type: 'u32' })]),
    ),
  proposed: (id: bigint, index: number, readyAt: bigint) =>
    rawEvent([sym('proposed'), u64(id), nativeToScVal(index, { type: 'u32' })], nativeToScVal(readyAt, { type: 'u64' })),
  blocked: (id: bigint, index: number, by: string) =>
    rawEvent([sym('blocked'), u64(id), nativeToScVal(index, { type: 'u32' })], addr(by)),
  finalized: (id: bigint, index: number) =>
    rawEvent([sym('finalized'), u64(id), nativeToScVal(index, { type: 'u32' })], xdr.ScVal.scvVoid()),
  approved: (id: bigint, index: number, verifier: string, approvalsCount: number, threshold: number) =>
    rawEvent(
      [sym('approved'), u64(id), nativeToScVal(index, { type: 'u32' })],
      xdr.ScVal.scvVec([
        addr(verifier),
        nativeToScVal(approvalsCount, { type: 'u32' }),
        nativeToScVal(threshold, { type: 'u32' }),
      ]),
    ),
  rejected: (id: bigint, index: number, verifier: string, reason: number, detailsUri: string) =>
    rawEvent(
      [sym('ml_rej'), u64(id), nativeToScVal(index, { type: 'u32' })],
      xdr.ScVal.scvVec([
        addr(verifier),
        nativeToScVal(reason, { type: 'u32' }),
        nativeToScVal(detailsUri, { type: 'string' }),
      ]),
    ),
  claimed: (id: bigint, amount: bigint) =>
    rawEvent([sym('claimed'), u64(id)], nativeToScVal(amount, { type: 'i128' })),
  paid: (id: bigint, recipient: string, amount: bigint) =>
    rawEvent([sym('paid'), u64(id), addr(recipient)], nativeToScVal(amount, { type: 'i128' })),
};
