import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findSourceMaps, uploadSourceMaps } from '../src/sourcemaps.ts';
import { main } from '../src/cli.ts';

function dist() {
  const d = mkdtempSync(join(tmpdir(), 'moooni-cli-'));
  mkdirSync(join(d, 'assets/chunks'), { recursive: true });
  mkdirSync(join(d, 'node_modules/x'), { recursive: true });
  for (const f of ['assets/app-1a2b.js', 'assets/chunks/c-9f.js']) {
    writeFileSync(join(d, f), '//');
    writeFileSync(join(d, `${f}.map`), '{"version":3,"sources":[],"mappings":""}');
  }
  writeFileSync(join(d, 'node_modules/x/y.js.map'), '{}');
  return d;
}
const silent = { log: () => {}, error: () => {} } as unknown as Console;

describe('moooni-cli sourcemaps', () => {
  it('names maps after the minified files they belong to, skipping node_modules', async () => {
    const d = dist();
    expect((await findSourceMaps(d, '~/')).map((m) => m.name)).toEqual(['~/assets/app-1a2b.js', '~/assets/chunks/c-9f.js']);
    expect((await findSourceMaps(join(d, 'assets'), 'https://cdn.test/static/')).map((m) => m.name)).toEqual([
      'https://cdn.test/static/app-1a2b.js',
      'https://cdn.test/static/chunks/c-9f.js',
    ]);
  });

  it('uploads with retries, reports failures, and can delete maps after upload', async () => {
    const d = dist();
    const calls: string[] = [];
    let first = true;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url} ${(init.headers as Record<string, string>).authorization}`);
      if (url.includes('chunks')) return new Response(JSON.stringify({ error: { message: 'not a source map' } }), { status: 400 });
      if (first) {
        first = false;
        return new Response('', { status: 503 });
      }
      return new Response('{}', { status: 201 });
    }) as unknown as typeof fetch;
    const r = await uploadSourceMaps({ endpoint: 'https://m.test/', apiKey: 'mk_adm_x', projectId: 'p1', release: '1.0 beta', maps: await findSourceMaps(d, '~/'), deleteAfter: true, fetch: fakeFetch, concurrency: 1 });
    expect(r.uploaded).toBe(1);
    expect(r.failed).toEqual([{ name: '~/assets/chunks/c-9f.js', error: '400 not a source map' }]);
    expect(calls[0]).toBe('POST https://m.test/api/v1/projects/p1/source-maps?release=1.0+beta&name=%7E%2Fassets%2Fapp-1a2b.js Bearer mk_adm_x');
    expect(existsSync(join(d, 'assets/app-1a2b.js.map'))).toBe(false); // uploaded → deleted
    expect(existsSync(join(d, 'assets/chunks/c-9f.js.map'))).toBe(true); // failed → kept
  });

  it('validates arguments', async () => {
    expect(await main(['sourcemaps', 'upload', dist()], {}, silent)).toBe(2);
    expect(await main(['--help'], {}, silent)).toBe(0);
    const lines: string[] = [];
    const out = { log: (l: string) => lines.push(l), error: (l: string) => lines.push(l) } as unknown as Console;
    expect(await main(['sourcemaps', 'upload', dist(), '--release', '1', '--dry-run'], { MOOONI_URL: 'https://m.test', MOOONI_API_KEY: 'k', MOOONI_PROJECT: 'p' }, out)).toBe(0);
    expect(lines.join('\n')).toContain('~/assets/app-1a2b.js  ←  ');
  });
});
