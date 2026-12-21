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

  it('decodes a milestone release with its proof', () => {
    const ev = decodeEvent(events.released(1n, 2, 400n, 'http://api.test/proofs/x'));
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
