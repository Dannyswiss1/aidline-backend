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

    const first = await send(URL_, { event: 'milestone_released' }, 'whsec_test');
    const second = await send(URL_, { event: 'milestone_released' }, 'whsec_test');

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

describe('other spellings of private addresses (#234)', () => {
  it('judges IPv4 mapped and other IPv4 embedding IPv6 forms by the IPv4 they carry', () => {
    const embedded = [
      '::ffff:127.0.0.1', // mapped, dotted
      '::ffff:7f00:1', // mapped, hex
      '0:0:0:0:0:ffff:7f00:1', // mapped, uncompressed
      '::ffff:169.254.169.254', // mapped cloud metadata address
      '::ffff:0:a00:1', // translated (::ffff:0:0/96), 10.0.0.1
      '::127.0.0.1', // IPv4 compatible (deprecated)
      '64:ff9b::7f00:1', // NAT64
      '64:ff9b::a9fe:a9fe', // NAT64 to the cloud metadata address
      '2002:7f00:1::', // 6to4 around 127.0.0.1
      '2002:a00:1::1', // 6to4 around 10.0.0.1
    ];
    for (const address of embedded) expect(isPrivateAddress(address), address).toBe(true);
    // The same forms around a public IPv4 address are allowed.
    for (const address of [
      '::ffff:8.8.8.8',
      '::ffff:808:808',
      '64:ff9b::808:808',
      '2002:808:808::',
    ]) {
      expect(isPrivateAddress(address), address).toBe(false);
    }
  });

  it('refuses the whole of 0.0.0.0/8 and other reserved IPv4 ranges', () => {
    for (const address of [
      '0.0.0.0',
      '0.1.2.3',
      '0.255.255.255',
      '192.0.0.8',
      '192.0.2.1',
      '255.255.255.255',
    ]) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
  });

  it('refuses Teredo, discard, documentation and site local IPv6 ranges', () => {
    for (const address of [
      '2001:0:4136:e378::1',
      '100::1',
      '2001:db8::1',
      'fec0::1',
      'fe80::1%eth0',
    ]) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
  });

  it('normalises numeric host spellings before checking them', () => {
    for (const host of [
      '2130706433',
      '0x7f000001',
      '0x7f.1',
      '127.1',
      '0177.0.0.1',
      '0',
      '0x0',
      '017700000001',
    ]) {
      expect(isPrivateHostname(host), host).toBe(true);
    }
    expect(isPrivateHostname('[::ffff:127.0.0.1]')).toBe(true);
    expect(isPrivateHostname('[0:0:0:0:0:ffff:a9fe:a9fe]')).toBe(true);
    expect(isPrivateHostname('LOCALHOST.')).toBe(true);
    // 134744072 is 8.8.8.8, a public address.
    expect(isPrivateHostname('134744072')).toBe(false);
  });

  it('refuses each form when it is what a name resolves to', async () => {
    for (const address of ['::ffff:127.0.0.1', '64:ff9b::a9fe:a9fe', '2002:a00:1::1', '0.1.2.3']) {
      await expect(assertPublicDestination(URL_, resolvesTo(address))).rejects.toThrow(
        'private address',
      );
    }
  });

  it('refuses each form in a URL without a lookup', async () => {
    const resolve = vi.fn(resolvesTo('93.184.216.34'));
    for (const url of [
      'http://2130706433/hook',
      'http://0x7f.1/hook',
      'http://[::ffff:127.0.0.1]/hook',
      'http://[64:ff9b::a9fe:a9fe]/hook',
    ]) {
      await expect(assertPublicDestination(url, resolve), url).rejects.toThrow('private address');
    }
    expect(resolve).not.toHaveBeenCalled();
  });
});
