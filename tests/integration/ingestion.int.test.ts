import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  call,
  createCtx,
  createKey,
  createProject,
  drain,
  ingest,
  setupAdmin,
  type Ctx,
  type Session,
} from './helpers.ts';

let ctx: Ctx;
let s: Session;
let project: string;
beforeAll(async () => (ctx = await createCtx({ INGEST_MAX_QUEUE_EVENTS: '50' })));
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  s = await setupAdmin(ctx);
  project = await createProject(ctx, s);
});

const log = (message: string, extra: object = {}) => ({ event_type: 'LOG', data: { message }, ...extra });

describe('ingestion API', () => {
  it('rejects missing, unknown, revoked and expired keys', async () => {
    expect(
      (await ctx.app.inject({ method: 'POST', url: '/api/v1/ingest/logs', payload: { events: [log('x')] } }))
        .statusCode,
    ).toBe(401);
    expect((await ingest(ctx, 'mk_srv_doesnotexistdoesnotexist', [log('x')])).statusCode).toBe(401);
    const k = await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project });
    expect((await ingest(ctx, k.token, [log('x')])).statusCode).toBe(202);
    await call(ctx, s, 'POST', `/api/v1/api-keys/${k.id}/revoke`);
    expect((await ingest(ctx, k.token, [log('x')])).statusCode).toBe(401);
    const e = await createKey(ctx, s, {
      type: 'SERVER_INGEST',
      projectId: project,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await ctx.s.prisma.apiKey.update({
      where: { id: e.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await ingest(ctx, e.token, [log('x')])).statusCode).toBe(401);
  });

  it('rotates keys: new key works, old key revoked', async () => {
    const k = await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project });
    const r = await call(ctx, s, 'POST', `/api/v1/api-keys/${k.id}/rotate`, {});
    expect(r.statusCode).toBe(201);
    expect((await ingest(ctx, r.json().token, [log('x')])).statusCode).toBe(202);
    expect((await ingest(ctx, k.token, [log('x')])).statusCode).toBe(401);
  });

  it('enforces browser key origins and query-param auth rules', async () => {
    const b = await createKey(ctx, s, {
      type: 'BROWSER_INGEST',
      projectId: project,
      allowedOrigins: ['https://shop.example.com'],
    });
    expect(
      (await ingest(ctx, b.token, [log('x')], { headers: { origin: 'https://evil.example.com' } }))
        .statusCode,
    ).toBe(403);
    expect(
      (await ingest(ctx, b.token, [log('x')], { headers: { origin: 'https://shop.example.com' } }))
        .statusCode,
    ).toBe(202);
    // sendBeacon style: key in query string, text/plain body.
    const beacon = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/ingest/events?key=${b.token}`,
      headers: { 'content-type': 'text/plain;charset=UTF-8', origin: 'https://shop.example.com' },
      payload: JSON.stringify({ events: [log('beacon')] }),
    });
    expect(beacon.statusCode).toBe(202);
    const srv = await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project });
    const viaQuery = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/ingest/events?key=${srv.token}`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ events: [log('x')] }),
    });
    expect(viaQuery.statusCode).toBe(401);
  });

  it('answers CORS preflight for browsers', async () => {
    const r = await ctx.app.inject({
      method: 'OPTIONS',
      url: '/api/v1/ingest/events',
      headers: { origin: 'https://a.example', 'access-control-request-method': 'POST' },
    });
    expect(r.statusCode).toBe(204);
    expect(r.headers['access-control-allow-origin']).toBe('https://a.example');
  });

  it('validates payloads and reports per-event rejections', async () => {
    const k = await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project });
    const bad = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/ingest/events',
      headers: { authorization: `Bearer ${k.token}`, 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(bad.statusCode).toBe(400);
    expect((await ingest(ctx, k.token, [])).statusCode).toBe(400);
    const r = await ingest(ctx, k.token, [
      log('ok'),
      { event_type: 'LOG', data: {} },
      { event_type: 'NOPE' },
      log('old', { timestamp: new Date(Date.now() - 30 * 86_400_000).toISOString() }),
      { event_type: 'PAGE_VIEW' },
    ]);
    expect(r.statusCode).toBe(202);
    const body = r.json();
    expect(body.accepted).toBe(1);
    expect(body.rejected.map((x: { index: number }) => x.index)).toEqual([1, 2, 3, 4]);
    expect(body.rejected[2].reason).toBe('timestamp_too_old');
  });

  it('accepts gzip and rejects oversized and decompression-bomb payloads', async () => {
    const k = await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project });
    const gz = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/ingest/logs',
      headers: {
        authorization: `Bearer ${k.token}`,
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      payload: gzipSync(JSON.stringify({ events: [log('compressed')] })),
    });
    expect(gz.statusCode).toBe(202);
    const big = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/ingest/logs',
      headers: { authorization: `Bearer ${k.token}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ events: [log('x'.repeat(1_100_000))] }),
    });
    expect(big.statusCode).toBe(413);
    const bomb = gzipSync(Buffer.alloc(20 * 1024 * 1024, 0x20));
    expect(bomb.length).toBeLessThan(1024 * 1024);
    const b = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/ingest/logs',
      headers: {
        authorization: `Bearer ${k.token}`,
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      payload: bomb,
    });
    expect(b.statusCode).toBe(413);
  });

  it('applies per-key rate limits with Retry-After', async () => {
    const k = await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project, rateLimitPerSec: 5 });
    expect(
      (
        await ingest(
          ctx,
          k.token,
          Array.from({ length: 10 }, () => log('x')),
        )
      ).statusCode,
    ).toBe(202);
    const r = await ingest(
      ctx,
      k.token,
      Array.from({ length: 10 }, () => log('x')),
    );
    expect(r.statusCode).toBe(429);
    expect(Number(r.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });

  it('sheds load with 429 when the queue is full (bounded queue)', async () => {
    const k = await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project });
    await new Promise((r) => setTimeout(r, 1100)); // let the cached depth forget earlier tests' events
    expect(
      (
        await ingest(
          ctx,
          k.token,
          Array.from({ length: 40 }, () => log('x')),
        )
      ).statusCode,
    ).toBe(202);
    const r = await ingest(
      ctx,
      k.token,
      Array.from({ length: 20 }, () => log('x')),
    );
    expect(r.statusCode).toBe(429);
    expect(r.headers['retry-after']).toBeDefined();
    await drain(ctx);
    await new Promise((r) => setTimeout(r, 1100)); // queue depth is a cached value refreshed every second
    expect(
      (
        await ingest(
          ctx,
          k.token,
          Array.from({ length: 20 }, () => log('x')),
        )
      ).statusCode,
    ).toBe(202);
  });

  it('truncates messages and bounds attributes', async () => {
    const k = await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project });
    const attrs = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`a${i}`, i]));
    await ingest(ctx, k.token, [log('m'.repeat(40_000), { attributes: attrs })]);
    await drain(ctx);
    const r = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/logs`)).json().data[0];
    expect(r.message.length).toBe(32 * 1024);
    expect(Object.keys(r.attributes)).toHaveLength(64);
  });
});
