// Which peers may tell us the client's address. Fastify's trustProxy walks X-Forwarded-For from the
// right (nearest hop first): every hop a trusted proxy vouches for is skipped, and the first address that
// is not a trusted proxy becomes req.ip. A client connecting directly (not from a trusted address) cannot
// spoof its IP with headers, and one going through Nginx cannot either, because Nginx appends the address
// it really saw ($proxy_add_x_forwarded_for).

import { BlockList, isIP } from 'node:net';

/** Loopback, private, link-local and carrier-grade NAT: a reverse proxy on this machine or a Docker / LAN network. */
const LOCAL = [
  '127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10',
  '::1/128', 'fc00::/7', 'fe80::/10',
];

/** Cloudflare edge ranges, https://www.cloudflare.com/ips/ (December 2026). */
export const CLOUDFLARE = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
  '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
];

/** Parses "10.0.0.0/8, 2001:db8::/32, 203.0.113.7" (a bare address = a single host). Throws on a bad entry. */
export function parseCidrs(list: string): string[] {
  return list.split(/[\s,]+/).filter(Boolean).map((entry) => {
    const [addr = '', bits] = entry.split('/');
    const family = isIP(addr);
    const max = family === 6 ? 128 : 32;
    const prefix = bits === undefined ? max : Number(bits);
    if (!family || !Number.isInteger(prefix) || prefix < 0 || prefix > max) throw new Error(`Invalid IP range: ${entry}`);
    return `${addr}/${prefix}`;
  });
}

/** "::ffff:1.2.3.4" (IPv4 on a dual-stack socket) → "1.2.3.4". */
const plain = (addr: string) => (addr.toLowerCase().startsWith('::ffff:') && isIP(addr.slice(7)) === 4 ? addr.slice(7) : addr);

/**
 * The trustProxy function for Fastify. `extra` adds ranges (another CDN, a load balancer);
 * `cloudflare: false` stops trusting Cloudflare's ranges.
 */
export function trustedProxies(opts: { extra?: string[]; cloudflare?: boolean } = {}): (addr: string) => boolean {
  const list = new BlockList();
  for (const cidr of [...LOCAL, ...(opts.cloudflare === false ? [] : CLOUDFLARE), ...(opts.extra ?? [])]) {
    const [addr = '', bits = ''] = cidr.split('/');
    list.addSubnet(addr, Number(bits), isIP(addr) === 6 ? 'ipv6' : 'ipv4');
  }
  return (addr: string) => {
    const a = plain(addr.trim());
    const family = isIP(a);
    return family !== 0 && list.check(a, family === 6 ? 'ipv6' : 'ipv4');
  };
}
