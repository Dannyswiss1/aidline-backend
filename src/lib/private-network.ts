import { isIP } from 'node:net';

/** True for IPv4 addresses a webhook must never reach: loopback, private, link local, reserved. */
function isPrivateIPv4(address: string): boolean {
  const [a = -1, b = -1] = address.split('.').map(Number);
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10.0.0.0/8
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10, carrier grade NAT
    (a === 169 && b === 254) || // link local, including the cloud metadata address
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
    (a === 192 && b === 168) || // 192.168.0.0/16
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15, benchmarking
    a >= 224 // multicast and reserved
  );
}

/** Converts the two hex groups of an IPv4 mapped address, such as `7f00:1`, to dotted form. */
function mappedHexToIPv4(tail: string): string | null {
  const groups = tail.split(':');
  if (groups.length !== 2) return null;
  const [high = NaN, low = NaN] = groups.map((g) => parseInt(g, 16));
  if (Number.isNaN(high) || Number.isNaN(low)) return null;
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

function isPrivateIPv6(address: string): boolean {
  const mapped = /^::ffff:(.+)$/.exec(address);
  if (mapped) {
    const tail = mapped[1] ?? '';
    const v4 = tail.includes('.') ? tail : mappedHexToIPv4(tail);
    // An IPv4 mapped address is judged by the IPv4 address it carries.
    return v4 === null || isPrivateAddress(v4);
  }
  return (
    address === '::' || // unspecified
    address === '::1' || // loopback
    /^f[cd]/.test(address) || // fc00::/7, unique local
    /^fe[89ab]/.test(address) || // fe80::/10, link local
    /^ff/.test(address) // ff00::/8, multicast
  );
}

/**
 * True when an IP address must not be used as a webhook destination. Anything that is
 * not an IP address is refused too, so callers never have to guess.
 */
export function isPrivateAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isPrivateIPv4(address);
  if (version === 6) return isPrivateIPv6(address.toLowerCase());
  return true;
}

/**
 * Checks a host name or IP literal from a URL without any DNS lookup. Used when a subscription
 * is created. The dispatcher also checks what the name resolves to, because DNS can change.
 */
export function isPrivateHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  return isIP(host) !== 0 && isPrivateAddress(host);
}
