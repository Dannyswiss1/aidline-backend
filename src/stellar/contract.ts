import {
  Account,
  Address,
  BASE_FEE,
  contract,
  Contract,
  Keypair,
  nativeToScVal,
  rpc,
  scValToNative,
  TransactionBuilder,
  type xdr,
} from '@stellar/stellar-sdk';

import { timeRpcCall } from '../metrics.js';

/** On chain campaign, as returned by the contract's `get_campaign`. */
export interface ChainCampaign {
  id: bigint;
  creator: string;
  beneficiary: string;
  verifier: string;
  kind: 'emergency' | 'climate';
  metadataUri: string;
  goal: bigint;
  minDonation: bigint | null;
  deadline: bigint;
  milestones: bigint[];
  milestonesReleased: number;
  raised: bigint;
  released: bigint;
  status: 'active' | 'completed' | 'cancelled';
}

/** One beneficiary of a split campaign and their share of each payout, in stroops. */
export interface CampaignBeneficiary {
  beneficiary: string;
  share: bigint;
}

export interface ContractReader {
  getCampaign(id: bigint): Promise<ChainCampaign>;
  getCampaignCount?: () => Promise<bigint>;
  /** Beneficiaries and their shares for a split campaign, when the contract exposes them. */
  getBeneficiaries?(id: bigint): Promise<CampaignBeneficiary[]>;
  /** Due date per milestone (aligned with `milestones`), null when a milestone has none. */
  getMilestoneDueDates?(id: bigint): Promise<(bigint | null)[]>;
}

/**
 * A verifier's track record as the contract keeps it, from `verifier_stats`.
 * The chain counts every approval itself, so these numbers stay right even
 * when the indexer had to recover from a gap in the event history.
 */
export interface ChainVerifierStats {
  campaignsAssigned: number;
  milestonesApproved: number;
  campaignsCompleted: number;
  campaignsCancelled: number;
  totalSlashed: bigint;
}

export interface VerifierStatsReader {
  getVerifierStats(verifier: string): Promise<ChainVerifierStats>;
}

/** The write side of the contract, used by the TTL keeper. */
export interface ContractTtlExtender {
  extendCampaignTtl(id: bigint): Promise<void>;
}

export class AidlineContract implements ContractReader, ContractTtlExtender, VerifierStatsReader {
  private readonly contract: Contract;

  constructor(
    private readonly server: rpc.Server,
    contractId: string,
    private readonly networkPassphrase: string,
    private readonly keeper?: Keypair,
  ) {
    this.contract = new Contract(contractId);
  }

  async getCampaign(id: bigint): Promise<ChainCampaign> {
    const raw = await this.read('get_campaign', nativeToScVal(id, { type: 'u64' }));
    return parseCampaign(raw);
  }

  /** The contract returns all zeros for an address that has never verified anything. */
  async getVerifierStats(verifier: string): Promise<ChainVerifierStats> {
    const raw = await this.read('verifier_stats', new Address(verifier).toScVal());
    return parseVerifierStats(raw);
  }

  /** Beneficiaries and their shares for a split campaign (`get_beneficiaries`). */
  async getBeneficiaries(id: bigint): Promise<CampaignBeneficiary[]> {
    const raw = await this.read('get_beneficiaries', nativeToScVal(id, { type: 'u64' }));
    return parseBeneficiaries(raw);
  }

  /** Due date per milestone aligned with `milestones`, null when unset (`milestone_due_dates`). */
  async getMilestoneDueDates(id: bigint): Promise<(bigint | null)[]> {
    const raw = await this.read('milestone_due_dates', nativeToScVal(id, { type: 'u64' }));
    return parseDueDates(raw);
  }

  /**
   * #22: bumps the storage TTL of one campaign. Unlike `read`, this is a real
   * transaction: it needs a funded source account and is signed by the keeper
   * key loaded from the environment.
   */
  async extendCampaignTtl(id: bigint): Promise<void> {
    if (!this.keeper) throw new Error('AIDLINE_KEEPER_SECRET is not configured');
    const source = await this.server.getAccount(this.keeper.publicKey());
    const raw = new TransactionBuilder(source, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(this.contract.call('extend_campaign_ttl', nativeToScVal(id, { type: 'u64' })))
      .setTimeout(30)
      .build();

    const sim = await timeRpcCall('simulateTransaction', () =>
      this.server.simulateTransaction(raw),
    );
    if (rpc.Api.isSimulationError(sim)) {
      throw new Error(`extend_campaign_ttl failed: ${sim.error}`);
    }
    if (rpc.Api.isSimulationRestore(sim)) {
      // The entry has already expired and needs a restore operation first. The
      // keeper deliberately bumps well before that point, so treat it as an
      // operator-visible error instead of silently skipping a campaign.
      throw new Error(`extend_campaign_ttl(${id}) needs a restore, entry has expired`);
    }

    const tx = rpc.assembleTransaction(raw, sim).build();
    tx.sign(this.keeper);
    const sent = await timeRpcCall('sendTransaction', () => this.server.sendTransaction(tx));
    if (sent.status !== 'PENDING') {
      throw new Error(`extend_campaign_ttl(${id}) was rejected: ${sent.status}`);
    }
  }

  private async read(method: string, ...args: xdr.ScVal[]): Promise<unknown> {
    // Read only calls are simulated, so the source account never needs to exist.
    const tx = new TransactionBuilder(new Account(contract.NULL_ACCOUNT, '0'), {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(30)
      .build();

    const sim = await timeRpcCall('simulateTransaction', () =>
      this.server.simulateTransaction(tx),
    );
    if (rpc.Api.isSimulationError(sim)) {
      throw new Error(`${method} failed: ${sim.error}`);
    }
    if (!sim.result) throw new Error(`${method} returned no result`);
    return scValToNative(sim.result.retval);
  }
}

// Unit enum variants decode as a one element array, for example ['Emergency'].
function variant(value: unknown): string {
  const name = Array.isArray(value) ? value[0] : value;
  return String(name).toLowerCase();
}

export function parseCampaign(raw: unknown): ChainCampaign {
  const c = raw as Record<string, unknown>;
  return {
    id: BigInt(c.id as bigint),
    creator: String(c.creator),
    beneficiary: String(c.beneficiary),
    verifier: String(c.verifier),
    kind: variant(c.kind) as ChainCampaign['kind'],
    metadataUri: String(c.metadata_uri),
    goal: BigInt(c.goal as bigint),
    minDonation:
      c.min_donation === undefined || c.min_donation === null
        ? null
        : BigInt(c.min_donation as bigint),
    deadline: BigInt(c.deadline as bigint),
    milestones: (c.milestones as bigint[]).map((m) => BigInt(m)),
    milestonesReleased: Number(c.milestones_released),
    raised: BigInt(c.raised as bigint),
    released: BigInt(c.released as bigint),
    status: variant(c.status) as ChainCampaign['status'],
  };
}

export function parseVerifierStats(raw: unknown): ChainVerifierStats {
  if (!raw || typeof raw !== 'object') throw new Error('verifier_stats did not return a struct');
  const s = raw as Record<string, unknown>;
  // u32 fields decode as numbers and the i128 as a bigint. Anything else means
  // the contract and this parser disagree, which must not turn into NaN.
  const field = (name: string): bigint => {
    const value = s[name];
    if (typeof value !== 'number' && typeof value !== 'bigint') {
      throw new Error(`verifier_stats is missing ${name}`);
    }
    return BigInt(value);
  };
  return {
    campaignsAssigned: Number(field('campaigns_assigned')),
    milestonesApproved: Number(field('milestones_approved')),
    campaignsCompleted: Number(field('campaigns_completed')),
    campaignsCancelled: Number(field('campaigns_cancelled')),
    totalSlashed: field('total_slashed'),
  };
}

function asArray(raw: unknown): unknown[] {
  return Array.isArray(raw) ? raw : [];
}

export function parseBeneficiaries(raw: unknown): CampaignBeneficiary[] {
  return asArray(raw).map((b) => {
    const x = b as Record<string, unknown>;
    return {
      beneficiary: String(x.beneficiary ?? x.account ?? x.address ?? ''),
      share: x.share === undefined || x.share === null ? 0n : BigInt(x.share as bigint),
    };
  });
}

export function parseDueDates(raw: unknown): (bigint | null)[] {
  return asArray(raw).map((d) => (d === null || d === undefined ? null : BigInt(d as bigint)));
}
