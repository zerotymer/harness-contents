import { BlockList, isIP } from 'node:net';

/** Strips brackets, an IPv6 zone and the IPv4-mapped prefix (`::ffff:1.2.3.4` → `1.2.3.4`). */
export function normalizeIp(raw: string): string {
  let ip = raw.trim().replace(/^\[(.*)\]$/, '$1');
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) ip = mapped[1] as string;
  return isIP(ip) === 6 ? ip.toLowerCase() : ip;
}

function family(ip: string): 'ipv4' | 'ipv6' | null {
  const version = isIP(ip);
  return version === 4 ? 'ipv4' : version === 6 ? 'ipv6' : null;
}

/**
 * Resolves the client IP for logs (spec §8-1). `X-Forwarded-For` is honoured only when the connecting
 * address is a trusted proxy (`HCS_TRUSTED_PROXIES`); then its entries are read right to left, skipping
 * trusted proxies, and the first untrusted address is the client. Otherwise the connecting address is used,
 * so a client cannot forge its address and the proxy itself is never reported as the client.
 */
export class ClientIpResolver {
  private readonly trusted = new BlockList();
  private readonly any: boolean;

  /** `proxies`: IPs or CIDR ranges (`10.0.0.0/8`, `fd00::/8`). Throws on a malformed entry. */
  constructor(proxies: readonly string[] = []) {
    for (const entry of proxies) {
      const [address = '', prefix, extra] = entry.split('/');
      const ip = normalizeIp(address);
      const type = family(ip);
      const bits = prefix === undefined ? undefined : Number(prefix);
      const maxBits = type === 'ipv4' ? 32 : 128;
      if (
        !type ||
        extra !== undefined ||
        (bits !== undefined && (!/^\d+$/.test(prefix as string) || (bits as number) > maxBits))
      ) {
        throw new Error(`HCS_TRUSTED_PROXIES has an invalid entry: "${entry}"`);
      }
      if (bits === undefined) this.trusted.addAddress(ip, type);
      else this.trusted.addSubnet(ip, bits, type);
    }
    this.any = proxies.length > 0;
  }

  isTrusted(ip: string): boolean {
    const type = family(ip);
    return this.any && type !== null && this.trusted.check(ip, type);
  }

  /** `remote`: the connecting address (undefined if unknown). `forwardedFor`: the `X-Forwarded-For` header. */
  resolve(remote: string | undefined, forwardedFor: string | undefined | null): string {
    const peer = remote ? normalizeIp(remote) : '';
    if (!family(peer)) return 'unknown';
    if (!forwardedFor || !this.isTrusted(peer)) return peer;
    const hops = forwardedFor.split(',').map(normalizeIp);
    for (let i = hops.length - 1; i >= 0; i--) {
      const hop = hops[i] as string;
      if (!family(hop)) return 'unknown';
      if (!this.isTrusted(hop)) return hop;
    }
    // Every hop is a trusted proxy: the leftmost is the best we know.
    return hops[0] || peer;
  }
}
