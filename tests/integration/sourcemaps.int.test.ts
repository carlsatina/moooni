import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script, createContext } from 'node:vm';
import { randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { findSourceMaps, uploadSourceMaps } from '@arshii/moooni-cli';
import { parseStack } from '../../packages/sdk-browser/src/errors.ts';
import { call, createCtx, createKey, createProject, drain, ingest, login, setupAdmin, type Ctx, type Session } from './helpers.ts';

const ORIGIN = 'https://shop.test';
let ctx: Ctx;
let s: Session;
let project: string;
let base: string;
beforeAll(async () => {
  ctx = await createCtx();
  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(ctx.app.server.address() as { port: number }).port}`;
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  s = await setupAdmin(ctx);
  project = await createProject(ctx, s);
});

/** A deployed site: minified bundle + map in dist/assets, and the error the browser SDK would report from it. */
async function deployedSite() {
  const out = await build({
    absWorkingDir: join(import.meta.dirname, '../../apps/worker/test/fixtures/sourcemap'),
    entryPoints: ['src/checkout.ts'],
    bundle: true,
    minify: true,
    sourcemap: 'external',
    format: 'iife',
    globalName: 'App',
    write: false,
    outdir: 'out',
  });
  const dist = mkdtempSync(join(tmpdir(), 'moooni-dist-'));
  mkdirSync(join(dist, 'assets'));
  const js = out.outputFiles.find((f) => f.path.endsWith('.js'))!.text;
  writeFileSync(join(dist, 'assets/app-7c1e.js'), js);
  writeFileSync(join(dist, 'assets/app-7c1e.js.map'), out.outputFiles.find((f) => f.path.endsWith('.map'))!.text);
  const vm = createContext({});
  new Script(js, { filename: `${ORIGIN}/assets/app-7c1e.js?v=3` }).runInContext(vm);
  let err: Error;
  try {
    new Script('App.onPayClicked()', { filename: `${ORIGIN}/` }).runInContext(vm);
  } catch (e) {
    err = e as Error;
  }
  return { dist, error: { type: err!.name, value: err!.message, stacktrace: { frames: parseStack(err!.stack, ORIGIN) } } };
}

describe('source maps', () => {
  it('CLI upload → minified browser error is stored with original frames', async () => {
    const { dist, error } = await deployedSite();
    const admin = await createKey(ctx, s, { type: 'ADMIN_API' });
    const r = await uploadSourceMaps({ endpoint: base, apiKey: admin.token, projectId: project, release: '2.0.0', maps: await findSourceMaps(dist, '~/') });
    expect(r).toEqual({ uploaded: 1, failed: [] });

    const list = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/source-maps`)).json();
    expect(list.releases).toEqual(['2.0.0']);
    expect(list.data[0]).toMatchObject({ name: '~/assets/app-7c1e.js', release: '2.0.0' });

    const token = (await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project })).token;
    const ev = (release: string) => ({ event_type: 'ERROR', event_id: randomUUID(), timestamp: new Date().toISOString(), release, data: { exceptions: [error] } });
    expect((await ingest(ctx, token, [ev('2.0.0'), ev('1.9.0')], { path: 'errors' })).statusCode).toBe(202);
    await drain(ctx);

    const issues = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/issues?sort=first_seen`)).json().data;
    // Same exception: symbolicated (2.0.0) and minified (1.9.0, no map) frames group differently.
    const mapped = issues.find((i: { culprit: string }) => i.culprit.includes('src/cart.ts'));
    expect(mapped).toMatchObject({ title: 'RangeError: negative price for B-2', culprit: 'totalOf in src/cart.ts' });
    const event = (await call(ctx, s, 'GET', `/api/v1/issues/${mapped.id}/events`)).json().data[0];
    const top = event.data.exceptions[0].stacktrace.frames.at(-1);
    expect(top).toMatchObject({ filename: 'src/cart.ts', lineno: 10, function: 'totalOf', in_app: true });
    expect(top.context_line.trim()).toBe('throw new RangeError(`negative price for ${item.sku}`);');
  });

  it('validates uploads and enforces permissions', async () => {
    const up = (sess: Session, body: string, q = 'release=1&name=~/a.js') =>
      ctx.app.inject({ method: 'POST', url: `/api/v1/projects/${project}/source-maps?${q}`, headers: { cookie: sess.cookie, 'x-csrf-token': sess.csrf, 'content-type': 'application/octet-stream' }, payload: body });
    const valid = '{"version":3,"sources":["a.ts"],"mappings":"AAAA"}';
    expect((await up(s, '{"version":2}')).statusCode).toBe(400);
    expect((await up(s, 'not json')).statusCode).toBe(400);
    expect((await up(s, valid, 'release=1&name=assets/a.js')).statusCode).toBe(400);
    const first = await up(s, valid);
    expect(first.statusCode).toBe(201);
    // Re-upload replaces (same release + name).
    const second = await up(s, valid.replace('AAAA', 'AACA'));
    expect(second.json().data.id).toBe(first.json().data.id);
    expect(second.json().data.sha256).not.toBe(first.json().data.sha256);

    await call(ctx, s, 'POST', `/api/v1/organizations/${s.orgId}/members`, { email: 'op@example.com', name: 'Op', role: 'OPERATOR', password: 'correct horse battery staple' });
    const op = await login(ctx, 'op@example.com');
    expect((await up(op, valid)).statusCode).toBe(403);
    expect((await call(ctx, op, 'DELETE', `/api/v1/source-maps/${first.json().data.id}`)).statusCode).toBe(403);
    expect((await call(ctx, s, 'DELETE', `/api/v1/source-maps/${first.json().data.id}`)).statusCode).toBe(204);
    expect((await call(ctx, s, 'GET', `/api/v1/projects/${project}/source-maps`)).json().data).toEqual([]);
  });
});
