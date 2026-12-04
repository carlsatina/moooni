import { execFileSync } from 'node:child_process';
import dgram from 'node:dgram';
import { mkdtempSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SsrfGuard, jsonAt, runDns, runHttp, runTcp, statusMatches } from '../src/index.ts';

const guard = new SsrfGuard({ allowCidrs: ['127.0.0.1/32'] });
let server: http.Server;
let base: string;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/json') return res.end(JSON.stringify({ data: { status: 'ok', items: [{ n: 3 }] } }));
    if (req.url === '/500') return (res.writeHead(500), res.end('boom'));
    if (req.url === '/hang') return; // never answers
    if (req.url === '/big') {
      res.write('x'.repeat(2 << 20));
      return res.end('NEEDLE');
    }
    if (req.url === '/loop') return (res.writeHead(302, { location: '/loop' }), res.end());
    res.end('<html>Welcome to the shop</html>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

describe('helpers', () => {
  it('matches status specs', () => {
    expect(statusMatches(204)).toBe(true);
    expect(statusMatches(404)).toBe(false);
    expect(statusMatches(404, '200,404')).toBe(true);
    expect(statusMatches(503, '500-599')).toBe(true);
  });
  it('reads JSON paths', () => expect(jsonAt({ a: { b: [{ c: 1 }] } }, 'a.b.0.c')).toBe(1));
});

describe('HTTP check', () => {
  it('passes, and checks keyword, JSON and status', async () => {
    expect(await runHttp(guard, { kind: 'http', url: `${base}/`, keyword: 'Welcome' }, 3000)).toMatchObject({ ok: true, statusCode: 200 });
    expect((await runHttp(guard, { kind: 'http', url: `${base}/`, keyword: 'Sold out', keywordAbsent: true }, 3000)).ok).toBe(true);
    expect(await runHttp(guard, { kind: 'http', url: `${base}/`, keyword: 'Error', keywordAbsent: false }, 3000)).toMatchObject({ ok: false, error: 'keyword "Error" not found' });
    expect((await runHttp(guard, { kind: 'http', url: `${base}/json`, jsonPath: 'data.status', jsonExpected: 'ok' }, 3000)).ok).toBe(true);
    expect(await runHttp(guard, { kind: 'http', url: `${base}/json`, jsonPath: 'data.items.0.n', jsonExpected: '4' }, 3000)).toMatchObject({ ok: false, error: 'data.items.0.n is 3, expected 4' });
    expect(await runHttp(guard, { kind: 'http', url: `${base}/500` }, 3000)).toMatchObject({ ok: false, statusCode: 500, error: 'unexpected status 500' });
    expect((await runHttp(guard, { kind: 'http', url: `${base}/500`, expectedStatus: '500' }, 3000)).ok).toBe(true);
  });

  it("sends the monitor's headers and body only to the configured site, not to other sites it redirects to", async () => {
    // Two origins (different ports): the configured site redirects to the other one.
    const seen: { origin: string; path: string; auth?: string; token?: string }[] = [];
    const record = (origin: string) => (req: http.IncomingMessage, res: http.ServerResponse) => {
      seen.push({ origin, path: req.url!, auth: req.headers.authorization, token: req.headers['x-api-token'] as string | undefined });
      if (req.url === '/same') return (res.writeHead(302, { location: '/landing' }), res.end());
      if (req.url === '/away') return (res.writeHead(302, { location: `${other}/landing` }), res.end());
      if (req.url === '/away-post') return (res.writeHead(307, { location: `${other}/landing` }), res.end());
      res.end('ok');
    };
    const a = http.createServer(record('a'));
    const b = http.createServer(record('b'));
    await Promise.all([a, b].map((srv) => new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))));
    const home = `http://127.0.0.1:${(a.address() as AddressInfo).port}`;
    const other = `http://127.0.0.1:${(b.address() as AddressInfo).port}`;
    const headers = { authorization: 'Bearer secret', 'x-api-token': 't0ken' };
    try {
      expect((await runHttp(guard, { kind: 'http', url: `${home}/same`, headers }, 3000)).ok).toBe(true);
      expect(seen.at(-1)).toEqual({ origin: 'a', path: '/landing', auth: 'Bearer secret', token: 't0ken' }); // same site: kept
      expect((await runHttp(guard, { kind: 'http', url: `${home}/away`, headers }, 3000)).ok).toBe(true);
      expect(seen.at(-1)).toEqual({ origin: 'b', path: '/landing', auth: undefined, token: undefined }); // other site: dropped
      const post = await runHttp(guard, { kind: 'http', url: `${home}/away-post`, method: 'POST', body: '{"password":"x"}', headers }, 3000);
      expect(post).toMatchObject({ ok: false, error: expect.stringMatching(/not followed to another site/) });
      expect(seen.at(-1)!.path).toBe('/away-post'); // the body was never sent to the other site
    } finally {
      for (const srv of [a, b]) {
        srv.closeAllConnections();
        srv.close();
      }
    }
  });

  it('times out, caps the body and stops redirect loops', async () => {
    const t = await runHttp(guard, { kind: 'http', url: `${base}/hang` }, 300);
    expect(t).toMatchObject({ ok: false, error: 'timed out' });
    expect(t.latencyMs).toBeLessThan(1000);
    // Only the first 1 MiB is read: a keyword after it is not found.
    expect(await runHttp(guard, { kind: 'http', url: `${base}/big`, keyword: 'NEEDLE' }, 3000)).toMatchObject({ ok: false, error: 'keyword "NEEDLE" not found' });
    expect(await runHttp(guard, { kind: 'http', url: `${base}/loop` }, 3000)).toMatchObject({ ok: false, statusCode: 302, error: 'more than 5 redirects' });
    expect((await runHttp(guard, { kind: 'http', url: `${base}/loop`, followRedirects: false }, 3000)).ok).toBe(true); // 302 is within 200-399
  });

  it('reports connection errors', async () => {
    const closed = await new Promise<number>((r) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as AddressInfo).port;
        s.close(() => r(p));
      });
    });
    expect(await runHttp(guard, { kind: 'http', url: `http://127.0.0.1:${closed}/` }, 2000)).toMatchObject({ ok: false, error: 'connection refused' });
  });

  it('checks TLS certificate validity and expiry', async (ctx) => {
    const dir = mkdtempSync(join(tmpdir(), 'moooni-tls-'));
    try {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '5', '-subj', '/CN=localhost', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')], { stdio: 'ignore' });
    } catch {
      ctx.skip();
    }
    const tls = https.createServer({ key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) }, (_q, s) => s.end('secure'));
    await new Promise<void>((r) => tls.listen(0, '127.0.0.1', r));
    const url = `https://127.0.0.1:${(tls.address() as AddressInfo).port}/`;
    try {
      expect(await runHttp(guard, { kind: 'http', url }, 3000)).toMatchObject({ ok: false, error: 'self-signed TLS certificate' });
      const r = await runHttp(guard, { kind: 'http', url, ignoreTlsErrors: true }, 3000);
      expect(r).toMatchObject({ ok: false, statusCode: 200, error: 'TLS certificate expires in 4 days' });
      expect(Date.parse(r.certExpiresAt!)).toBeGreaterThan(Date.now());
      expect((await runHttp(guard, { kind: 'http', url, ignoreTlsErrors: true, certExpiryDays: 3 }, 3000)).ok).toBe(true);
    } finally {
      tls.closeAllConnections();
      tls.close();
    }
  });
});

describe('TCP check', () => {
  it('connects, refuses private targets', async () => {
    const port = Number(new URL(base).port);
    expect((await runTcp(guard, { kind: 'tcp', host: '127.0.0.1', port }, 2000)).ok).toBe(true);
    expect(await runTcp(guard, { kind: 'tcp', host: '10.0.0.1', port: 22 }, 2000)).toMatchObject({ ok: false, error: expect.stringMatching(/not allowed/) });
    expect(await runTcp(guard, { kind: 'tcp', host: '127.0.0.1', port: 70000 }, 2000)).toMatchObject({ ok: false, error: 'invalid port' });
  });
});

describe('DNS check', () => {
  /** Minimal authoritative responder: A records shop.test → 93.184.215.14 (public) and db.internal.test → 10.1.2.3. */
  let dnsServer: dgram.Socket;
  let dnsPort: number;
  beforeAll(async () => {
    dnsServer = dgram.createSocket('udp4');
    dnsServer.on('message', (q, rinfo) => {
      const qEnd = q.indexOf(0, 12) + 5; // end of QNAME + QTYPE + QCLASS
      const name = [];
      for (let i = 12; q[i]; i += q[i]! + 1) name.push(q.subarray(i + 1, i + 1 + q[i]!).toString());
      const ip = ({ 'shop.test': [93, 184, 215, 14], 'db.internal.test': [10, 1, 2, 3] } as Record<string, number[]>)[name.join('.')];
      const found = !!ip;
      const header = Buffer.from([q[0]!, q[1]!, 0x84, found ? 0x00 : 0x03, 0, 1, 0, found ? 1 : 0, 0, 0, 0, 0]);
      const answer = found ? Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...ip]) : Buffer.alloc(0);
      dnsServer.send(Buffer.concat([header, q.subarray(12, qEnd), answer]), rinfo.port, rinfo.address);
    });
    await new Promise<void>((r) => dnsServer.bind(0, '127.0.0.1', r));
    dnsPort = dnsServer.address().port;
  });
  afterAll(() => dnsServer.close());

  it('resolves and compares answers', async () => {
    const server = `127.0.0.1:${dnsPort}`;
    expect((await runDns(guard, { kind: 'dns', host: 'shop.test', server, expected: '93.184.215.14' }, 2000)).ok).toBe(true);
    expect(await runDns(guard, { kind: 'dns', host: 'shop.test', server, expected: '198.51.100.1' }, 2000)).toMatchObject({ ok: false, error: expect.stringMatching(/no A record contains/) });
    expect(await runDns(guard, { kind: 'dns', host: 'nope.test', server }, 2000)).toMatchObject({ ok: false, error: 'no A records' });
  });

  it('does not reveal internal addresses', async () => {
    const server = `127.0.0.1:${dnsPort}`;
    const r = await runDns(guard, { kind: 'dns', host: 'db.internal.test', server, expected: 'x' }, 2000);
    expect(r).toMatchObject({ ok: false, error: 'db.internal.test resolves to a private or reserved address, which is not allowed' });
    expect(r.error).not.toContain('10.1.2.3');
    // A guess at the address does not confirm it either.
    expect((await runDns(guard, { kind: 'dns', host: 'db.internal.test', server, expected: '10.1.2.3' }, 2000)).ok).toBe(false);
    // With the platform's own resolver, an internal name is refused before any record is queried (here TXT).
    const internal = new SsrfGuard({ resolver: async (h) => (h === 'postgres.svc.cluster.local' ? [{ address: '10.96.12.4', family: 4 }] : []) });
    const txt = await runDns(internal, { kind: 'dns', host: 'postgres.svc.cluster.local', recordType: 'TXT' }, 2000);
    expect(txt).toMatchObject({ ok: false, error: expect.stringMatching(/private or reserved address/) });
  });

  it('refuses a resolver on a private address', async () => {
    expect(await runDns(guard, { kind: 'dns', host: 'shop.test', server: '10.0.0.53' }, 2000)).toMatchObject({ ok: false, error: expect.stringMatching(/not allowed/) });
  });
});
