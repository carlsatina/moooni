import dns from 'node:dns';
import net from 'node:net';

/**
 * SSRF guard for outbound requests to user-supplied targets (uptime checks, webhooks).
 * - Destinations in private, loopback, link-local, CGNAT, multicast, reserved and documentation ranges are refused,
 *   including IPv4-mapped / NAT64 / 6to4 / Teredo IPv6 forms that embed an IPv4 address.
 * - The host is resolved once per connection and the connection is made to that vetted address (`lookup` hook), so a
 *   DNS answer that changes between check and connect (rebinding) cannot redirect the request.
 * - Callers re-validate every redirect hop.
 * Operators can allow specific internal ranges (`UPTIME_ALLOW_CIDRS`).
 */
export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfError';
  }
}

const DENY_V4 = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24',
  '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24',
  '224.0.0.0/4', '240.0.0.0/4',
];
const DENY_V6 = [
  '::/96' /* unspecified, loopback, IPv4-compatible */, '64:ff9b::/96', '64:ff9b:1::/48', '100::/64', '2001::/32', '2001:db8::/32', '2002::/16',
  'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8',
];

export type Resolver = (host: string) => Promise<{ address: string; family: 4 | 6 }[]>;
const systemResolver: Resolver = async (host) =>
  (await dns.promises.lookup(host, { all: true, verbatim: true })).map((a) => ({ address: a.address, family: a.family as 4 | 6 }));

export interface GuardOptions {
  /** CIDRs that are allowed even though they are in a denied range (operator setting). */
  allowCidrs?: string[];
  resolver?: Resolver;
}

function addCidr(list: net.BlockList, cidr: string) {
  const [ip, bits] = cidr.split('/');
  const type = net.isIPv6(ip!) ? 'ipv6' : 'ipv4';
  if (!net.isIP(ip!)) throw new Error(`invalid CIDR: ${cidr}`);
  list.addSubnet(ip!, Number(bits ?? (type === 'ipv6' ? 128 : 32)), type);
}

export class SsrfGuard {
  readonly #deny = new net.BlockList();
  readonly #allow = new net.BlockList();
  readonly #resolver: Resolver;
  constructor(opts: GuardOptions = {}) {
    for (const c of DENY_V4) addCidr(this.#deny, c);
    for (const c of DENY_V6) addCidr(this.#deny, c);
    for (const c of opts.allowCidrs ?? []) addCidr(this.#allow, c.trim());
    this.#resolver = opts.resolver ?? systemResolver;
  }

  /** True when connecting to this IP address is refused. */
  isBlocked(ip: string): boolean {
    const type = net.isIP(ip) === 6 ? 'ipv6' : net.isIP(ip) === 4 ? 'ipv4' : null;
    if (!type) return true;
    if (this.#allow.check(ip, type)) return false;
    // BlockList checks IPv4-mapped IPv6 (::ffff:a.b.c.d, ::ffff:7f00:1) against the IPv4 rules.
    return this.#deny.check(ip, type);
  }

  /** Resolves a host and returns a permitted address, or throws SsrfError. Every resolved address must be permitted. */
  async resolve(host: string): Promise<{ address: string; family: 4 | 6 }> {
    const h = host.replace(/^\[|\]$/g, '');
    if (net.isIP(h)) {
      if (this.isBlocked(h)) throw new SsrfError(`destination ${h} is not allowed (private or reserved address)`);
      return { address: h, family: net.isIP(h) as 4 | 6 };
    }
    if (!h || h.length > 253) throw new SsrfError('invalid host name');
    let addrs: { address: string; family: 4 | 6 }[];
    try {
      addrs = await this.#resolver(h);
    } catch (err) {
      throw Object.assign(new Error(`DNS lookup failed for ${h}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`), { code: 'DNS' });
    }
    if (!addrs.length) throw Object.assign(new Error(`DNS lookup returned no address for ${h}`), { code: 'DNS' });
    const bad = addrs.find((a) => this.isBlocked(a.address));
    if (bad) throw new SsrfError(`${h} resolves to ${bad.address}, which is not allowed (private or reserved address)`);
    return addrs[0]!;
  }

  /**
   * A `lookup` for http.request / net.connect that resolves through the guard. Node does not call it for IP literals,
   * so callers must check those with `resolve()` first (`assertUrl` does).
   */
  lookup(): net.LookupFunction {
    return ((hostname: string, options: dns.LookupOptions, cb: (...args: unknown[]) => void) => {
      this.resolve(hostname).then(
        (a) => (options?.all ? cb(null, [{ address: a.address, family: a.family }]) : cb(null, a.address, a.family)),
        (err) => cb(err),
      );
    }) as unknown as net.LookupFunction;
  }

  /** Validates an http(s) URL: scheme, no credentials, permitted destination. Returns the parsed URL. */
  async assertUrl(raw: string | URL): Promise<URL> {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw new SsrfError('invalid URL');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new SsrfError(`scheme ${u.protocol} is not allowed`);
    if (u.username || u.password) throw new SsrfError('credentials in URLs are not allowed');
    await this.resolve(u.hostname);
    return u;
  }
}
