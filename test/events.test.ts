import { xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import { decodeEvent } from '../src/stellar/events.js';
import { account, events } from './helpers.js';

describe('decodeEvent', () => {
  it('decodes a donation', () => {
    const donor = account();
    const ev = decodeEvent(events.donated(7n, donor, 2500n));
    expect(ev).toMatchObject({ type: 'donated', campaignId: 7n, donor, amount: 2500n });
  });

  it('decodes the minimum donation from the campaign-created event', () => {
    const creator = account();
    expect(decodeEvent(events.created(7n, creator, 2500n))).toMatchObject({
      type: 'campaign_created',
      campaignId: 7n,
      minDonation: 2500n,
    });
  });

  it('decodes a milestone release fee and proof', () => {
    const ev = decodeEvent(events.released(1n, 2, 400n, 'http://api.test/proofs/x', 25n));
    expect(ev).toMatchObject({
      type: 'milestone_released',
      campaignId: 1n,
      index: 2,
      amount: 400n,
      fee: 25n,
      proofUri: 'http://api.test/proofs/x',
    });
  });

  it('defaults the fee to zero for legacy milestone release events', () => {
    expect(decodeEvent(events.releasedLegacy(1n, 2, 400n, 'ipfs://proof'))).toMatchObject({
      type: 'milestone_released',
      amount: 400n,
      fee: 0n,
      proofUri: 'ipfs://proof',
    });
  });

  it('decodes verifier updates', () => {
    const v = account();
    expect(decodeEvent(events.verifier(v, false))).toMatchObject({
      type: 'verifier_updated',
      verifier: v,
      active: false,
    });
  });

  it('decodes token allowlist and contract lifecycle events', () => {
    const token = account();
    const hash = 'a'.repeat(64);
    expect(decodeEvent(events.tokenAllowlistUpdated(token, true))).toMatchObject({
      type: 'token_allowlist_updated',
      token,
      allowed: true,
    });
    expect(decodeEvent(events.paused())).toMatchObject({ type: 'contract_paused' });
    expect(decodeEvent(events.unpaused())).toMatchObject({ type: 'contract_unpaused' });
    expect(decodeEvent(events.upgraded(hash))).toMatchObject({
      type: 'contract_upgraded',
      wasmHash: hash,
    });
    expect(decodeEvent(events.migrated(2, 3))).toMatchObject({
      type: 'contract_migrated',
      fromVersion: 2,
      toVersion: 3,
    });
  });

  it('decodes milestone challenge, approval, rejection, claim and paid events', () => {
    const verifier = account();
    const recipient = account();
    expect(decodeEvent(events.proposed(9n, 1, 1700000000n))).toMatchObject({
      type: 'milestone_proposed',
      campaignId: 9n,
      index: 1,
      readyAt: 1700000000n,
    });
    expect(decodeEvent(events.blocked(9n, 1, verifier))).toMatchObject({
      type: 'milestone_blocked',
      campaignId: 9n,
      index: 1,
      blockedBy: verifier,
    });
    expect(decodeEvent(events.finalized(9n, 1))).toMatchObject({
      type: 'milestone_finalized',
      campaignId: 9n,
      index: 1,
    });
    expect(decodeEvent(events.approved(9n, 1, verifier, 2, 3))).toMatchObject({
      type: 'milestone_approved',
      campaignId: 9n,
      index: 1,
      verifier,
      approvalsCount: 2,
      threshold: 3,
    });
    expect(decodeEvent(events.rejected(9n, 1, verifier, 7, 'ipfs://reason'))).toMatchObject({
      type: 'milestone_rejected',
      campaignId: 9n,
      index: 1,
      verifier,
      reason: 7,
      detailsUri: 'ipfs://reason',
    });
    expect(decodeEvent(events.claimed(9n, 500n))).toMatchObject({
      type: 'claimed',
      campaignId: 9n,
      amount: 500n,
    });
    expect(decodeEvent(events.paid(9n, recipient, 250n))).toMatchObject({
      type: 'paid',
      campaignId: 9n,
      recipient,
      amount: 250n,
    });
  });

  it('ignores unknown events', () => {
    const raw = events.donated(1n, account(), 1n);
    raw.topic[0] = xdr.ScVal.scvSymbol('something_new');
    expect(decodeEvent(raw)).toBeNull();
  });

  it('returns null for an unknown topic whatever its data holds', () => {
    const raw = {
      ...events.refunded(1n, account(), 5n),
      topic: [xdr.ScVal.scvSymbol('something_new')],
    };
    expect(decodeEvent(raw)).toBeNull();
  });

  it('throws rather than inventing an amount when a refund has no amount', () => {
    const raw = { ...events.refunded(1n, account(), 5n), value: xdr.ScVal.scvMap([]) };
    expect(() => decodeEvent(raw)).toThrow(TypeError);
  });

  it('throws when a donation amount is text instead of an integer', () => {
    const raw = { ...events.donated(1n, account(), 1n), value: xdr.ScVal.scvString('lots') };
    expect(() => decodeEvent(raw)).toThrow(SyntaxError);
  });

  it('throws when a campaign id topic is not an integer', () => {
    const raw = {
      ...events.donated(1n, account(), 1n),
      topic: [xdr.ScVal.scvSymbol('donated'), xdr.ScVal.scvSymbol('abc')],
    };
    expect(() => decodeEvent(raw)).toThrow(SyntaxError);
  });
});
