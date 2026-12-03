import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SsrfError, SsrfGuard, runHttp, type Resolver } from '../src/index.ts';

/** A local server plays a "public" site: 127.0.0.1 is allowed explicitly; every other private address stays denied. */
let server: http.Server;
let port: number;
const hits: string[] = [];
beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits.push(req.url!);
    const go = (to: string) => (res.writeHead(302, { location: to }), res.end());
    if (req.url === '/to-localhost') return go(`http://localhost:${port}/admin`);
    if (req.url === '/to-metadata') return go('http://169.254.169.254/latest/meta-data/');
    if (req.url === '/to-mapped') return go(`http://[::ffff:10.0.0.1]:${port}/admin`);
    if (req.url === '/to-decimal') return go(`http://167772161:${port}/admin`); // 10.0.0.1
    if (req.url === '/to-file') return go('file:///etc/passwd');
    if (req.url === '/to-public') return go(`http://public.test:${port}/ok`);
    res.end('ok');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => server.close());

const zone: Record<string, string[]> = {
  'public.test': ['127.0.0.1'],
  localhost: ['::1', '127.0.0.2'],
  'internal.test': ['10.1.2.3'],
  'mixed.test': ['127.0.0.1', '192.168.1.10'],
  'metadata.test': ['169.254.169.254'],
};
const resolver: Resolver = async (h) => {
  const a = zone[h];
  if (!a) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
  return a.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }) as const);
};
const guard = new SsrfGuard({ allowCidrs: ['127.0.0.1/32'], resolver });

describe('SSRF guard', () => {
  it.each([
    '127.0.0.2', '10.0.0.1', '172.16.5.4', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    '198.18.0.1', '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:10.0.0.1', '::ffff:a9fe:a9fe', '::127.0.0.2',
    '64:ff9b::a00:1', '2002:a00:1::', '2001:0:a00:1::',
  ])('denies %s', (ip) => expect(guard.isBlocked(ip)).toBe(true));

  it.each(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8', '127.0.0.1' /* explicitly allowed */])('permits %s', (ip) =>
    expect(guard.isBlocked(ip)).toBe(false),
  );

  it.each([
    ['http://10.0.0.1/', 'not allowed'],
    ['http://[::1]:8080/', 'not allowed'],
    ['http://2130706434/', 'not allowed'], // 127.0.0.2 in decimal
    ['http://0x7f.2/', 'not allowed'],
    ['http://[::ffff:169.254.169.254]/', 'not allowed'],
    ['http://internal.test/', 'resolves to 10.1.2.3'],
    ['http://mixed.test/', 'resolves to 192.168.1.10'], // one private answer is enough to refuse
    ['http://metadata.test/latest', 'resolves to 169.254.169.254'],
    ['file:///etc/passwd', 'scheme file: is not allowed'],
    ['gopher://public.test/', 'scheme gopher: is not allowed'],
    ['http://user:pw@public.test/', 'credentials'],
  ])('refuses %s', async (url, msg) => {
    await expect(guard.assertUrl(url)).rejects.toThrow(msg);
    await expect(guard.assertUrl(url)).rejects.toBeInstanceOf(SsrfError);
  });

  it.each(['/to-localhost', '/to-metadata', '/to-mapped', '/to-decimal', '/to-file'])('blocks redirect %s', async (path) => {
    hits.length = 0;
    const r = await runHttp(guard, { kind: 'http', url: `http://public.test:${port}${path}` }, 3000);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not allowed/);
    expect(hits).toEqual([path]); // the redirect target was never requested
  });

  it('follows permitted redirects', async () => {
    const r = await runHttp(guard, { kind: 'http', url: `http://public.test:${port}/to-public`, keyword: 'ok' }, 3000);
    expect(r).toMatchObject({ ok: true, statusCode: 200, finalUrl: `http://public.test:${port}/ok` });
  });

  it('pins the connection to the vetted address (DNS rebinding)', async () => {
    // First answer public, every later answer private: the request must never reach a private address.
    let calls = 0;
    const rebinding = new SsrfGuard({
      allowCidrs: ['127.0.0.1/32'],
      resolver: async () => [{ address: calls++ === 0 ? '127.0.0.1' : '10.0.0.1', family: 4 }],
    });
    hits.length = 0;
    const r = await runHttp(rebinding, { kind: 'http', url: `http://rebind.test:${port}/x` }, 3000);
    // assertUrl saw the public answer; the connection's own lookup got the private one and was refused.
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/resolves to 10\.0\.0\.1/);
    expect(hits).toEqual([]);
  });
});
