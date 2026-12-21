import { describe, expect, it, vi } from 'vitest';

import { isPrivateAddress, isPrivateHostname } from '../src/lib/private-network.js';
import {
  assertPublicDestination,
  createHttpSend,
  type HostResolver,
} from '../src/webhooks/dispatcher.js';

const URL_ = 'https://hooks.example.org/milestones';

/** A resolver that answers every name with the given addresses, so no real DNS is used. */
function resolvesTo(...addresses: string[]): HostResolver {
  return async () => addresses.map((address) => ({ address }));
}

describe('webhook destinations (#232)', () => {
  it('refuses a public name that resolves to a loopback address', async () => {
    await expect(assertPublicDestination(URL_, resolvesTo('127.0.0.1'))).rejects.toThrow(
      'hooks.example.org resolves to a private address',
    );
  });

  it('refuses when any one of several resolved addresses is private', async () => {
    const resolve = resolvesTo('93.184.216.34', '10.0.0.5');
    await expect(assertPublicDestination(URL_, resolve)).rejects.toThrow('private address');
  });

  it('refuses the cloud metadata, link local, unique local and mapped addresses', async () => {
    const privateAddresses = [
      '169.254.169.254',
      '::1',
      'fd00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
    ];
    for (const address of privateAddresses) {
      await expect(assertPublicDestination(URL_, resolvesTo(address))).rejects.toThrow(
        'private address',
      );
    }
  });

  it('accepts a name whose addresses are all public', async () => {
    await expect(
      assertPublicDestination(URL_, resolvesTo('93.184.216.34', '2606:4700::1111')),
    ).resolves.toBeUndefined();
  });

  it('refuses a name that resolves to no address', async () => {
    await expect(assertPublicDestination(URL_, resolvesTo())).rejects.toThrow(
      'no address found for hooks.example.org',
    );
  });

  it('checks an IP literal without a lookup', async () => {
    const resolve = vi.fn(resolvesTo('93.184.216.34'));
    await expect(assertPublicDestination('http://[::1]:8080/hook', resolve)).rejects.toThrow(
      'private address',
    );
    expect(resolve).not.toHaveBeenCalled();
  });

  it('resolves the host again before every delivery', async () => {
    const resolve = vi.fn(resolvesTo('127.0.0.1'));
    const send = createHttpSend({ allowPrivate: false, resolve });

    const first = await send(URL_, { event: 'milestone_released' });
    const second = await send(URL_, { event: 'milestone_released' });

    expect(resolve).toHaveBeenCalledTimes(2);
    expect(first).toEqual({ ok: false, error: 'hooks.example.org resolves to a private address' });
    expect(second.ok).toBe(false);
  });
});

describe('private address rules', () => {
  it('flags private IPv4 ranges and leaves public ones alone', () => {
    for (const address of ['10.0.0.1', '172.16.0.1', '192.168.1.1', '100.64.0.1', '0.0.0.0']) {
      expect(isPrivateAddress(address)).toBe(true);
    }
    expect(isPrivateAddress('172.32.0.1')).toBe(false);
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
    expect(isPrivateAddress('2606:4700::1111')).toBe(false);
  });

  it('refuses anything that is not an IP address when asked about it as one', () => {
    expect(isPrivateAddress('example.org')).toBe(true);
  });

  it('checks host names and literals without DNS', () => {
    expect(isPrivateHostname('localhost')).toBe(true);
    expect(isPrivateHostname('printer.local')).toBe(true);
    expect(isPrivateHostname('[::1]')).toBe(true);
    expect(isPrivateHostname('169.254.169.254')).toBe(true);
    expect(isPrivateHostname('example.org')).toBe(false);
  });

  it('does not treat public names that start with fc or fd as IPv6 addresses', () => {
    expect(isPrivateHostname('fcbank.example')).toBe(false);
    expect(isPrivateHostname('fdroid.example')).toBe(false);
  });
});
