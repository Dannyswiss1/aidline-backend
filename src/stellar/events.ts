import { rpc, scValToNative } from '@stellar/stellar-sdk';

interface EventBase {
  eventId: string;
  ledger: number;
  txHash: string;
  closedAt: Date;
  contractId: string;
}

export type AidlineEvent = EventBase &
  (
    | { type: 'campaign_created'; campaignId: bigint; minDonation: bigint | null }
    | { type: 'donated'; campaignId: bigint; donor: string; amount: bigint }
    | {
        type: 'milestone_released';
        campaignId: bigint;
        index: number;
        amount: bigint;
        fee: bigint;
        proofUri: string;
      }
    | { type: 'campaign_cancelled'; campaignId: bigint }
    | { type: 'refunded'; campaignId: bigint; donor: string; amount: bigint }
    | { type: 'verifier_updated'; verifier: string; active: boolean }
    | { type: 'verifier_reassigned'; campaignId: bigint; oldVerifier: string; newVerifier: string }
    | {
        type: 'sponsor_pool_deposited';
        campaignId: bigint;
        sponsor: string;
        amount: bigint;
        ratioBps: number;
        cap: bigint;
      }
    | {
        type: 'sponsor_pool_matched';
        campaignId: bigint;
        sponsor: string;
        donor: string;
        donationAmount: bigint;
        matchedAmount: bigint;
      }
    | { type: 'sponsor_pool_returned'; campaignId: bigint; sponsor: string; amount: bigint }
    | { type: 'admin_added'; admin: string }
    | { type: 'admin_removed'; admin: string }
    | { type: 'token_allowlist_updated'; token: string; allowed: boolean }
    | { type: 'contract_paused' }
    | { type: 'contract_unpaused' }
    | { type: 'contract_upgraded'; wasmHash: string }
    | { type: 'contract_migrated'; fromVersion: number; toVersion: number }
    | {
        type: 'pledge_created';
        campaignId: bigint;
        donor: string;
        pledgeId: bigint;
        amount: bigint;
      }
    | { type: 'pledge_pulled'; campaignId: bigint; donor: string; pledgeId: bigint; amount: bigint }
    | {
        type: 'pledge_skipped';
        campaignId: bigint;
        donor: string;
        pledgeId: bigint;
        reason: number;
      }
    | { type: 'pledge_settlement'; campaignId: bigint; milestoneIndex: number; amount: bigint }
    | { type: 'verifier_bond_posted'; verifier: string; amount: bigint }
    | { type: 'verifier_deregistered'; verifier: string; deregisteredAt: bigint }
    | { type: 'bond_withdrawn'; verifier: string; amount: bigint }
    | { type: 'bond_slashed'; verifier: string; campaignId: bigint; amount: bigint }
    | {
        type: 'emergency_advance_released';
        campaignId: bigint;
        verifier: string;
        milestoneIndex: number;
        amount: bigint;
      }
    | { type: 'milestone_proposed'; campaignId: bigint; index: number; readyAt: bigint }
    | { type: 'milestone_blocked'; campaignId: bigint; index: number; blockedBy: string }
    | { type: 'milestone_finalized'; campaignId: bigint; index: number }
    | {
        type: 'milestone_approved';
        campaignId: bigint;
        index: number;
        verifier: string;
        approvalsCount: number;
        threshold: number;
      }
    | {
        type: 'milestone_rejected';
        campaignId: bigint;
        index: number;
        verifier: string;
        reason: number;
        detailsUri: string;
      }
    | { type: 'claimed'; campaignId: bigint; amount: bigint }
    | { type: 'paid'; campaignId: bigint; recipient: string; amount: bigint }
  );

/**
 * Turns a raw RPC event into a typed Aidline event. Returns null for events
 * this indexer does not know about, so new contract events never crash it.
 */
export function decodeEvent(ev: rpc.Api.EventResponse): AidlineEvent | null {
  const topics = ev.topic.map((t) => scValToNative(t));
  const data = (scValToNative(ev.value) ?? {}) as Record<string, unknown>;
  const base: EventBase = {
    eventId: ev.id,
    ledger: ev.ledger,
    txHash: ev.txHash,
    closedAt: new Date(ev.ledgerClosedAt),
    contractId: String(ev.contractId ?? ''),
  };

  switch (topics[0]) {
    case 'created':
    case 'campaign_created': {
      const minDonationValue = Array.isArray(data)
        ? data[6]
        : (data as Record<string, unknown>).min_donation;
      return {
        ...base,
        type: 'campaign_created',
        campaignId: BigInt(topics[1]),
        minDonation:
          minDonationValue === undefined || minDonationValue === null
            ? null
            : BigInt(minDonationValue as bigint),
      };
    }
    case 'donated':
      return {
        ...base,
        type: 'donated',
        campaignId: BigInt(topics[1]),
        donor: String(topics[2]),
        amount: BigInt(
          typeof data === 'object' && !Array.isArray(data) && 'amount' in data
            ? (data.amount as bigint)
            : scValToNative(ev.value),
        ),
      };
    case 'released':
    case 'milestone_released': {
      const releaseValues = Array.isArray(data) ? data : null;
      const legacyRelease = releaseValues !== null && typeof releaseValues[1] === 'string';
      const feeValue =
        releaseValues && !legacyRelease
          ? releaseValues[1]
          : ((data as Record<string, unknown>).fee ?? 0n);
      return {
        ...base,
        type: 'milestone_released',
        campaignId: BigInt(topics[1]),
        index: topics[0] === 'released' ? Number(topics[2]) : Number(data.index),
        amount: BigInt((topics[0] === 'released' ? releaseValues?.[0] : data.amount) as bigint),
        fee: BigInt(feeValue as bigint),
        proofUri: String(
          topics[0] === 'released' ? releaseValues?.[legacyRelease ? 1 : 3] : data.proof_uri,
        ),
      };
    }
    case 'canceled':
    case 'campaign_cancelled':
      return { ...base, type: 'campaign_cancelled', campaignId: BigInt(topics[1]) };
    case 'admin_added':
    case 'admin_add':
      return { ...base, type: 'admin_added', admin: String(topics[1] ?? data.admin) };
    case 'admin_removed':
    case 'admin_remove':
      return { ...base, type: 'admin_removed', admin: String(topics[1] ?? data.admin) };
    case 'tok_allow': {
      const allowed = scValToNative(ev.value);
      if (typeof allowed !== 'boolean') {
        throw new TypeError('tok_allow event must contain a boolean');
      }
      return { ...base, type: 'token_allowlist_updated', token: String(topics[1]), allowed };
    }
    case 'paused':
      return { ...base, type: 'contract_paused' };
    case 'unpaused':
      return { ...base, type: 'contract_unpaused' };
    case 'upgraded': {
      const wasmHash = scValToNative(ev.value);
      if (!(wasmHash instanceof Uint8Array) || wasmHash.byteLength !== 32) {
        throw new TypeError('upgraded event must contain a 32-byte wasm hash');
      }
      return {
        ...base,
        type: 'contract_upgraded',
        wasmHash: Buffer.from(wasmHash).toString('hex'),
      };
    }
    case 'migrated': {
      const versions = Array.isArray(data)
        ? data
        : [(data as Record<string, unknown>).from, (data as Record<string, unknown>).to];
      if (versions.length < 2) {
        throw new TypeError('migrated event must contain from and to versions');
      }
      const fromVersion = Number(versions[0]);
      const toVersion = Number(versions[1]);
      if (
        !Number.isSafeInteger(fromVersion) ||
        fromVersion < 0 ||
        !Number.isSafeInteger(toVersion) ||
        toVersion < 0
      ) {
        throw new TypeError('migrated event versions must be non-negative integers');
      }
      return { ...base, type: 'contract_migrated', fromVersion, toVersion };
    }
    case 'refunded':
      return {
        ...base,
        type: 'refunded',
        campaignId: BigInt(topics[1]),
        donor: String(topics[2]),
        amount: BigInt(data.amount as bigint),
      };
    case 'verifier':
    case 'verifier_updated':
      return {
        ...base,
        type: 'verifier_updated',
        verifier: String(topics[1]),
        active: Boolean(topics[0] === 'verifier' ? scValToNative(ev.value) : data.active),
      };
    case 'pledge_created':
      return {
        ...base,
        type: 'pledge_created',
        campaignId: BigInt(topics[1]),
        donor: String(topics[2]),
        pledgeId: BigInt(data.pledge_id as bigint),
        amount: BigInt(data.pledged_amount as bigint),
      };
    case 'pledge_pulled':
      return {
        ...base,
        type: 'pledge_pulled',
        campaignId: BigInt(topics[1]),
        donor: String(topics[2]),
        pledgeId: BigInt(data.pledge_id as bigint),
        amount: BigInt(data.pulled_amount as bigint),
      };
    case 'pledge_skipped':
      return {
        ...base,
        type: 'pledge_skipped',
        campaignId: BigInt(topics[1]),
        donor: String(topics[2]),
        pledgeId: BigInt(data.pledge_id as bigint),
        reason: Number(data.reason),
      };
    case 'pledge_settlement':
      return {
        ...base,
        type: 'pledge_settlement',
        campaignId: BigInt(topics[1]),
        milestoneIndex: Number(data.milestone_index),
        amount: BigInt(data.total_pledged_pulled as bigint),
      };
    case 'verifier_bond_posted':
      return {
        ...base,
        type: 'verifier_bond_posted',
        verifier: String(topics[1]),
        amount: BigInt(data.amount as bigint),
      };
    case 'verifier_deregistered':
      return {
        ...base,
        type: 'verifier_deregistered',
        verifier: String(topics[1]),
        deregisteredAt: BigInt(data.deregistered_at as bigint),
      };
    case 'bond_withdrawn':
      return {
        ...base,
        type: 'bond_withdrawn',
        verifier: String(topics[1]),
        amount: BigInt(data.amount as bigint),
      };
    case 'bond_slashed':
      return {
        ...base,
        type: 'bond_slashed',
        verifier: String(topics[1]),
        campaignId: BigInt(topics[2]),
        amount: BigInt(data.slashed_amount as bigint),
      };
    case 'emergency_advance_released':
      return {
        ...base,
        type: 'emergency_advance_released',
        campaignId: BigInt(topics[1]),
        verifier: String(topics[2]),
        milestoneIndex: Number(data.milestone_index),
        amount: BigInt(data.amount as bigint),
      };
    // Restored after a merge dropped them: verifier reassignment (Danlee76, 4ff0c42) and
    // sponsor pool events (Samuel Mmaduabuchi, e6eaeaa).
    case 'vf_reass': {
      const values = scValToNative(ev.value) as unknown[];
      return {
        ...base,
        type: 'verifier_reassigned',
        campaignId: BigInt(topics[1]),
        oldVerifier: String(values[0]),
        newVerifier: String(values[1]),
      };
    }
    case 'sp_depos': {
      const values = scValToNative(ev.value) as unknown[];
      return {
        ...base,
        type: 'sponsor_pool_deposited',
        campaignId: BigInt(topics[1]),
        sponsor: String(topics[2]),
        amount: BigInt(values[0] as bigint),
        ratioBps: Number(values[1]),
        cap: BigInt(values[2] as bigint),
      };
    }
    case 'sp_match': {
      const values = scValToNative(ev.value) as unknown[];
      return {
        ...base,
        type: 'sponsor_pool_matched',
        campaignId: BigInt(topics[1]),
        sponsor: String(topics[2]),
        donor: String(values[0]),
        donationAmount: BigInt(values[1] as bigint),
        matchedAmount: BigInt(values[2] as bigint),
      };
    }
    case 'sp_ret':
      return {
        ...base,
        type: 'sponsor_pool_returned',
        campaignId: BigInt(topics[1]),
        sponsor: String(topics[2]),
        amount: BigInt(scValToNative(ev.value) as bigint),
      };
    case 'proposed':
      return {
        ...base,
        type: 'milestone_proposed',
        campaignId: BigInt(topics[1]),
        index: Number(topics[2]),
        readyAt: BigInt(scValToNative(ev.value) as bigint),
      };
    case 'blocked':
      return {
        ...base,
        type: 'milestone_blocked',
        campaignId: BigInt(topics[1]),
        index: Number(topics[2]),
        blockedBy: String(scValToNative(ev.value)),
      };
    case 'finalized':
      return {
        ...base,
        type: 'milestone_finalized',
        campaignId: BigInt(topics[1]),
        index: Number(topics[2]),
      };
    case 'approved': {
      const values = asEventArray(data, ev.value);
      return {
        ...base,
        type: 'milestone_approved',
        campaignId: BigInt(topics[1]),
        index: Number(topics[2]),
        verifier: String(values[0]),
        approvalsCount: Number(values[1]),
        threshold: Number(values[2]),
      };
    }
    case 'ml_rej': {
      const values = asEventArray(data, ev.value);
      return {
        ...base,
        type: 'milestone_rejected',
        campaignId: BigInt(topics[1]),
        index: Number(topics[2]),
        verifier: String(values[0]),
        reason: Number(values[1]),
        detailsUri: String(values[2]),
      };
    }
    case 'claimed':
      return {
        ...base,
        type: 'claimed',
        campaignId: BigInt(topics[1]),
        amount: BigInt(scValToNative(ev.value) as bigint),
      };
    case 'paid':
      return {
        ...base,
        type: 'paid',
        campaignId: BigInt(topics[1]),
        recipient: String(topics[2]),
        amount: BigInt(scValToNative(ev.value) as bigint),
      };
    default:
      return null;
  }
}

function asEventArray(data: unknown, value: rpc.Api.EventResponse['value']): unknown[] {
  if (Array.isArray(data)) return data;
  const native = scValToNative(value);
  return Array.isArray(native) ? native : [];
}
