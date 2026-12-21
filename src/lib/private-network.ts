import { isIP } from 'node:net';

/**
 * Decides whether a webhook may be sent to an address (#232, #234).
 *
 * Every check works on the address's bytes, never on its spelling, so `::ffff:127.0.0.1`,
 * `::ffff:7f00:1`, `0:0:0:0:0:ffff:7f00:1` and `127.0.0.1` are all the same loopback address.
 * Host names are first normalised the way the WHATWG URL parser does it, which turns numeric
 * spellings such as `2130706433`, `0x7f.1` or `0177.0.0.1` into `127.0.0.1`.
 */

/** Parses dotted IPv4 (`a.b.c.d`, as `isIP` accepts it) into four bytes. */
function ipv4Bytes(address: string): number[] {
  return address.split('.').map(Number);
}

/** Parses any IPv6 spelling `isIP` accepts, including `::` and a dotted IPv4 tail, into 16 bytes. */
function ipv6Bytes(address: string): number[] {
  // Drop a zone id such as `%eth0`, then write a dotted IPv4 tail as two hex groups.
  const text = (address.split('%')[0] ?? '').replace(
    /(\d+)\.(\d+)\.(\d+)\.(\d+)$/,
    (_m, a, b, c, d) => [((+a << 8) | +b).toString(16), ((+c << 8) | +d).toString(16)].join(':'),
  );
  const [head = '', tail] = text.split('::');
  const groups = (part: string) => (part ? part.split(':') : []);
  const left = groups(head);
  const right = tail === undefined ? [] : groups(tail);
  const zeros = Array<string>(8 - left.length - right.length).fill('0');
  return [...left, ...zeros, ...right].flatMap((group) => {
    const word = parseInt(group, 16);
    return [word >> 8, word & 255];
  });
}

const inRange = (bytes: number[], prefix: number[], bits: number): boolean => {
  for (let i = 0; i < bits; i++) {
    const byte = i >> 3;
    const mask = 0x80 >> (i & 7);
    if (((bytes[byte] ?? 0) & mask) !== ((prefix[byte] ?? 0) & mask)) return false;
  }
  return true;
};

/** IPv4 ranges a webhook must never reach. */
const PRIVATE_IPV4: [number[], number][] = [
  [[0, 0, 0, 0], 8], // "this network", including 0.0.0.0
  [[10, 0, 0, 0], 8], // private
  [[100, 64, 0, 0], 10], // carrier grade NAT
  [[127, 0, 0, 0], 8], // loopback
  [[169, 254, 0, 0], 16], // link local, including the cloud metadata address
  [[172, 16, 0, 0], 12], // private
  [[192, 0, 0, 0], 24], // IETF protocol assignments
  [[192, 0, 2, 0], 24], // documentation
  [[192, 88, 99, 0], 24], // deprecated 6to4 relay anycast
  [[192, 168, 0, 0], 16], // private
  [[198, 18, 0, 0], 15], // benchmarking
  [[198, 51, 100, 0], 24], // documentation
  [[203, 0, 113, 0], 24], // documentation
  [[224, 0, 0, 0], 3], // multicast, reserved and broadcast (224.0.0.0 and up)
];

function isPrivateIPv4Bytes(bytes: number[]): boolean {
  return PRIVATE_IPV4.some(([prefix, bits]) => inRange(bytes, prefix, bits));
}

/** IPv6 ranges a webhook must never reach, other than the ones that carry an IPv4 address. */
const PRIVATE_IPV6: [number[], number][] = [
  [[], 128], // :: unspecified
  [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1], 128], // ::1 loopback
  [[0x01, 0x00], 64], // 100::/64 discard only
  [[0x20, 0x01, 0x00, 0x00], 32], // 2001::/32 Teredo, which tunnels to arbitrary IPv4
  [[0x20, 0x01, 0x0d, 0xb8], 32], // 2001:db8::/32 documentation
  [[0xfc], 7], // fc00::/7 unique local
  [[0xfe, 0x80], 10], // fe80::/10 link local
  [[0xfe, 0xc0], 10], // fec0::/10 deprecated site local
  [[0xff], 8], // ff00::/8 multicast
];

/**
 * Prefixes whose addresses embed an IPv4 address. Such an address is judged by the IPv4
 * address it carries, which is what a dual stack host or a translator would connect to.
 */
const EMBEDS_IPV4: { prefix: number[]; bits: number; at: number }[] = [
  { prefix: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], bits: 96, at: 12 }, // ::ffff:0:0/96 mapped
  { prefix: [0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0], bits: 96, at: 12 }, // ::ffff:0:0:0/96 translated
  { prefix: [], bits: 96, at: 12 }, // ::/96 IPv4 compatible (deprecated)
  { prefix: [0x00, 0x64, 0xff, 0x9b], bits: 96, at: 12 }, // 64:ff9b::/96 NAT64
  { prefix: [0x00, 0x64, 0xff, 0x9b, 0x00, 0x01], bits: 48, at: 12 }, // 64:ff9b:1::/48 local NAT64
  { prefix: [0x20, 0x02], bits: 16, at: 2 }, // 2002::/16 6to4
];

function isPrivateIPv6Bytes(bytes: number[]): boolean {
  if (PRIVATE_IPV6.some(([prefix, bits]) => inRange(bytes, prefix, bits))) return true;
  const embedding = EMBEDS_IPV4.find(({ prefix, bits }) => inRange(bytes, prefix, bits));
  return embedding ? isPrivateIPv4Bytes(bytes.slice(embedding.at, embedding.at + 4)) : false;
}

/**
 * True when an IP address must not be used as a webhook destination. Anything that is
 * not an IP address is refused too, so callers never have to guess.
 */
export function isPrivateAddress(rawAddress: string): boolean {
  const address = rawAddress.replace(/^\[|\]$/g, '');
  const version = isIP(address);
  if (version === 4) return isPrivateIPv4Bytes(ipv4Bytes(address));
  if (version === 6) return isPrivateIPv6Bytes(ipv6Bytes(address.toLowerCase()));
  return true;
}

/**
 * Normalises a host the way `new URL()` does, so `2130706433`, `0x7f000001`, `127.1` and
 * `0177.0.0.1` all come back as `127.0.0.1`, and IPv6 is compressed. Returns null when the
 * WHATWG URL parser rejects the host.
 */
export function normalizeHost(rawHost: string): string | null {
  const host = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  try {
    const parsed = new URL(`http://${host.includes(':') ? `[${host}]` : host}/`).hostname;
    return parsed.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  } catch {
    return null;
  }
}

/**
 * Checks a host name or IP literal from a URL without any DNS lookup. Used when a subscription
 * is created. The dispatcher also checks what the name resolves to, because DNS can change.
 */
export function isPrivateHostname(rawHost: string): boolean {
  const host = normalizeHost(rawHost);
  if (host === null) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  return isIP(host) !== 0 && isPrivateAddress(host);
}
