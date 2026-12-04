import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { TLSSocket } from 'node:tls';
import { SsrfError, type SsrfGuard } from './ssrf.ts';

export interface HttpCheckConfig {
  kind: 'http';
  url: string;
  method?: 'GET' | 'HEAD' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** e.g. "200-299", "200,204", default "200-399". */
  expectedStatus?: string;
  /** Body must contain (or, with keywordAbsent, must not contain) this text. */
  keyword?: string;
  keywordAbsent?: boolean;
  /** Dot path into a JSON body (`data.status`, `items.0.ok`) and the value it must equal (string comparison). */
  jsonPath?: string;
  jsonExpected?: string;
  followRedirects?: boolean;
  maxRedirects?: number;
  /** Fail when the TLS certificate expires within this many days (default 14; 0 disables). */
  certExpiryDays?: number;
  ignoreTlsErrors?: boolean;
}
export interface TcpCheckConfig {
  kind: 'tcp';
  host: string;
  port: number;
}
export interface DnsCheckConfig {
  kind: 'dns';
  host: string;
  recordType?: 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT' | 'NS';
  /** At least one answer must contain this text (case-insensitive). */
  expected?: string;
  /** Resolver address, `ip` or `ip:port` / `[ipv6]:port` (default: system resolver). Checked by the SSRF guard. */
  server?: string;
}
export type CheckConfig = HttpCheckConfig | TcpCheckConfig | DnsCheckConfig;

export interface CheckResult {
  ok: boolean;
  latencyMs: number;
  statusCode?: number;
  /** Short reason for a failure (or a warning on success). */
  error?: string;
  certExpiresAt?: string;
  finalUrl?: string;
}

export const MAX_BODY_BYTES = 1 << 20;
const REDIRECT = new Set([301, 302, 303, 307, 308]);
const UA = 'Moooni-Uptime/1.0 (+https://github.com/arshii/moooni)';

export function statusMatches(code: number, spec = '200-399'): boolean {
  return spec.split(',').some((part) => {
    const [a, b] = part.trim().split('-').map(Number);
    if (a === undefined || Number.isNaN(a)) return false;
    return b === undefined ? code === a : code >= a && code <= b!;
  });
}

export function jsonAt(value: unknown, path: string): unknown {
  let cur = value;
  for (const key of path.split('.').filter(Boolean)) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

interface Hop {
  status: number;
  location?: string;
  body: Buffer;
  certValidTo?: string;
}

function request(guard: SsrfGuard, url: URL, cfg: HttpCheckConfig, method: string, body: string | undefined, signal: AbortSignal, readBody: boolean): Promise<Hop> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      url,
      {
        method,
        headers: { 'user-agent': UA, accept: '*/*', ...(cfg.headers ?? {}), ...(body ? { 'content-length': Buffer.byteLength(body) } : {}) },
        lookup: guard.lookup(),
        agent: false, // a fresh connection per check: no pooled socket bypasses the guard
        signal,
        ...(url.protocol === 'https:' ? { rejectUnauthorized: !cfg.ignoreTlsErrors, servername: net.isIP(url.hostname) ? undefined : url.hostname } : {}),
      },
      (res) => {
        let certValidTo: string | undefined;
        const sock = res.socket as TLSSocket;
        if (typeof sock.getPeerCertificate === 'function') {
          const c = sock.getPeerCertificate();
          if (c?.valid_to) certValidTo = new Date(c.valid_to).toISOString();
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (d: Buffer) => {
          if (!readBody) return;
          size += d.length;
          if (size <= MAX_BODY_BYTES) chunks.push(d);
          else res.destroy(); // stop reading; what was read is checked
        });
        const done = () => resolve({ status: res.statusCode ?? 0, location: res.headers.location, body: Buffer.concat(chunks), certValidTo });
        res.on('end', done);
        res.on('close', done);
        res.on('error', (e) => (size > MAX_BODY_BYTES ? done() : reject(e)));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

function describe(err: unknown): string {
  const e = err as NodeJS.ErrnoException & { name?: string };
  if (e instanceof SsrfError) return e.message;
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'timed out';
  const map: Record<string, string> = {
    ECONNREFUSED: 'connection refused',
    ECONNRESET: 'connection reset',
    ENOTFOUND: 'host not found',
    EHOSTUNREACH: 'host unreachable',
    ENETUNREACH: 'network unreachable',
    CERT_HAS_EXPIRED: 'TLS certificate has expired',
    DEPTH_ZERO_SELF_SIGNED_CERT: 'self-signed TLS certificate',
    SELF_SIGNED_CERT_IN_CHAIN: 'self-signed certificate in chain',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS certificate cannot be verified',
    ERR_TLS_CERT_ALTNAME_INVALID: 'TLS certificate does not match the host name',
  };
  return (e?.code && map[e.code]) || (e?.message ?? String(err)).slice(0, 300);
}

export async function runHttp(guard: SsrfGuard, cfg: HttpCheckConfig, timeoutMs: number, now = () => performance.now()): Promise<CheckResult> {
  const t0 = now();
  const signal = AbortSignal.timeout(timeoutMs);
  const maxRedirects = cfg.followRedirects === false ? 0 : (cfg.maxRedirects ?? 5);
  let url: URL;
  let method = cfg.method ?? 'GET';
  let body = cfg.body;
  const needBody = !!(cfg.keyword || cfg.jsonPath) && method !== 'HEAD';
  try {
    url = await guard.assertUrl(cfg.url);
    const origin = url.origin;
    let hopCfg = cfg;
    for (let hop = 0; ; hop++) {
      const res = await request(guard, url, hopCfg, method, body, signal, needBody);
      if (REDIRECT.has(res.status) && res.location && hop < maxRedirects) {
        url = await guard.assertUrl(new URL(res.location, url)); // every hop is checked again
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
          method = 'GET';
          body = undefined;
        }
        // The monitor's headers and body (often credentials) are for the configured site only, as in browsers.
        if (url.origin !== origin) {
          if (body !== undefined) throw new Error(`redirected to ${url.origin} with the request body; not followed to another site`);
          hopCfg = { ...cfg, headers: undefined };
        }
        continue;
      }
      if (REDIRECT.has(res.status) && res.location && maxRedirects > 0)
        return { ok: false, latencyMs: Math.round(now() - t0), statusCode: res.status, finalUrl: url.toString(), error: `more than ${maxRedirects} redirects` };
      const r: CheckResult = { ok: true, latencyMs: Math.round(now() - t0), statusCode: res.status, finalUrl: url.toString() };
      if (res.certValidTo) r.certExpiresAt = res.certValidTo;
      if (!statusMatches(res.status, cfg.expectedStatus)) return { ...r, ok: false, error: `unexpected status ${res.status}` };
      const text = res.body.toString('utf8');
      if (cfg.keyword) {
        const found = text.includes(cfg.keyword);
        if (found === !!cfg.keywordAbsent) return { ...r, ok: false, error: cfg.keywordAbsent ? `keyword "${cfg.keyword}" found` : `keyword "${cfg.keyword}" not found` };
      }
      if (cfg.jsonPath) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return { ...r, ok: false, error: 'response is not valid JSON' };
        }
        const v = jsonAt(parsed, cfg.jsonPath);
        const got = v === undefined ? 'undefined' : typeof v === 'string' ? v : JSON.stringify(v);
        if (cfg.jsonExpected !== undefined && got !== cfg.jsonExpected) return { ...r, ok: false, error: `${cfg.jsonPath} is ${got.slice(0, 100)}, expected ${cfg.jsonExpected}` };
      }
      const days = cfg.certExpiryDays ?? 14;
      if (r.certExpiresAt && days > 0) {
        const left = (Date.parse(r.certExpiresAt) - Date.now()) / 86_400_000;
        if (left < days) return { ...r, ok: false, error: left < 0 ? 'TLS certificate has expired' : `TLS certificate expires in ${Math.floor(left)} days` };
      }
      return r;
    }
  } catch (err) {
    return { ok: false, latencyMs: Math.round(now() - t0), error: describe(err) };
  }
}

export async function runTcp(guard: SsrfGuard, cfg: TcpCheckConfig, timeoutMs: number): Promise<CheckResult> {
  const t0 = performance.now();
  try {
    if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) throw new Error('invalid port');
    const { address } = await guard.resolve(cfg.host);
    await new Promise<void>((resolve, reject) => {
      const sock = net.connect({ host: address, port: cfg.port, timeout: timeoutMs });
      sock.once('connect', () => (sock.destroy(), resolve()));
      sock.once('timeout', () => (sock.destroy(), reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))));
      sock.once('error', reject);
    });
    return { ok: true, latencyMs: Math.round(performance.now() - t0) };
  } catch (err) {
    return { ok: false, latencyMs: Math.round(performance.now() - t0), error: describe(err) };
  }
}

export async function runDns(guard: SsrfGuard, cfg: DnsCheckConfig, timeoutMs: number): Promise<CheckResult> {
  const t0 = performance.now();
  try {
    const resolver = new dns.promises.Resolver({ timeout: timeoutMs, tries: 1 });
    if (cfg.server) {
      const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(cfg.server) ?? /^([^:]+)(?::(\d+))?$/.exec(cfg.server) ?? [cfg.server, cfg.server];
      const host = m[1]!;
      if (!net.isIP(host)) throw new Error('DNS server must be an IP address');
      const { address } = await guard.resolve(host); // a resolver on a private address is refused
      resolver.setServers([m[2] ? (net.isIPv6(address) ? `[${address}]:${m[2]}` : `${address}:${m[2]}`) : address]);
    }
    const type = cfg.recordType ?? 'A';
    // Internal names must not be explorable through checks: a name that resolves to a private or reserved address is
    // refused like an HTTP target would be. With the platform's own resolver this is checked before any query.
    const refused = (): CheckResult => ({ ok: false, latencyMs: Math.round(performance.now() - t0), error: `${cfg.host} resolves to a private or reserved address, which is not allowed` });
    if (!cfg.server) {
      try {
        await guard.resolve(cfg.host);
      } catch (err) {
        if (err instanceof SsrfError) return refused();
        // Not resolvable to an address (no A/AAAA record): the record query below decides.
      }
    }
    const answers = (await resolver.resolve(cfg.host, type)) as unknown[];
    if ((type === 'A' || type === 'AAAA') && answers.some((a) => guard.isBlocked(String(a)))) return refused();
    const flat = answers.map((a) => (Array.isArray(a) ? a.join('') : typeof a === 'object' && a ? Object.values(a).join(' ') : String(a)));
    const latencyMs = Math.round(performance.now() - t0);
    if (!flat.length) return { ok: false, latencyMs, error: `no ${type} records` };
    if (cfg.expected && !flat.some((v) => v.toLowerCase().includes(cfg.expected!.toLowerCase())))
      return { ok: false, latencyMs, error: `no ${type} record contains "${cfg.expected}" (got ${flat.slice(0, 3).join(', ').slice(0, 200)})` };
    return { ok: true, latencyMs };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    const msg = e.code === 'ENOTFOUND' || e.code === 'ENODATA' ? `no ${cfg.recordType ?? 'A'} records` : e.code === 'ETIMEOUT' ? 'timed out' : describe(err);
    return { ok: false, latencyMs: Math.round(performance.now() - t0), error: msg };
  }
}

export function runCheck(guard: SsrfGuard, cfg: CheckConfig, timeoutMs = 10_000): Promise<CheckResult> {
  switch (cfg.kind) {
    case 'http':
      return runHttp(guard, cfg, timeoutMs);
    case 'tcp':
      return runTcp(guard, cfg, timeoutMs);
    case 'dns':
      return runDns(guard, cfg, timeoutMs);
  }
}
