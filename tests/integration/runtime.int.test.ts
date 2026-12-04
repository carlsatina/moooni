import type { AddressInfo } from 'node:net';
import { NodeClient } from '@arshii/monitor-node';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { call, createCtx, createKey, createProject, drain, setupAdmin, type Ctx, type Session } from './helpers.ts';

let ctx: Ctx;
let s: Session;
let project: string;
let token: string;
let base: string;

beforeAll(async () => {
  ctx = await createCtx();
  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  s = await setupAdmin(ctx);
  project = await createProject(ctx, s);
  token = (await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project, rateLimitPerSec: 10_000 })).token;
});

describe('application runtime metrics (Node SDK)', () => {
  it('stores process samples from the SDK and serves services, instances and series', async () => {
    // Some allocation so the samples have heap and GC activity; the SDK samples every second here.
    const junk: number[][] = [];
    const c2 = new NodeClient({ endpoint: base, apiKey: token, service: 'checkout', release: '3.1.0', environment: 'production', hostId: 'app-1', captureUnhandled: false, flushInterval: 10, processMetricsInterval: 1000 });
    for (let i = 0; i < 200; i++) junk.push(Array.from({ length: 5000 }, (_, j) => j * i));
    await new Promise((r) => setTimeout(r, 2300));
    await c2.close(2000);
    await drain(ctx);

    const r = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/runtime`)).json().data;
    expect(r.services).toEqual([{ service: 'checkout', instances: 1, lastSeen: expect.any(String) }]);
    const [inst] = r.instances;
    expect(inst).toMatchObject({ service: 'checkout', environment: 'production', hostId: 'app-1', pid: process.pid, runtime: 'node', runtimeVersion: process.versions.node, release: '3.1.0' });
    expect(inst.rss).toBeGreaterThan(10e6);
    expect(inst.heapUsed).toBeGreaterThan(0);
    expect(inst.eventLoopUtilization).toBeGreaterThanOrEqual(0);
    expect(inst.cpuPct).toBeGreaterThanOrEqual(0);

    const series = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/runtime/series?service=checkout&from=${new Date(Date.now() - 3_600_000).toISOString()}`)).json().data;
    expect(series.stepSeconds).toBe(60);
    const filled = series.points.filter((p: { instances: number }) => p.instances > 0);
    expect(filled.length).toBeGreaterThanOrEqual(1);
    expect(filled.at(-1).rss).toBeGreaterThan(10e6);
    expect(filled.at(-1).gcPauseMsPerMin).toBeGreaterThanOrEqual(0);
    expect(junk.length).toBe(200);

    // Application processes are not servers.
    expect((await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers`)).json().data).toEqual([]);
  });

  it('keeps samples per process and per service, filtered by environment', async () => {
    const ev = (service: string, pid: number, env: string, ts: number, rss: number) => ({
      event_type: 'METRIC', event_id: crypto.randomUUID(), timestamp: new Date(ts).toISOString(), host_id: 'h1', service, environment: env,
      data: { kind: 'process', runtime: 'node', runtime_version: '24.1.0', pid, uptime_sec: 100, cpu_pct: 12.5, rss, heap_used: rss / 2, heap_total: rss * 0.6, event_loop: { p50_ms: 10, p99_ms: 20, max_ms: 50, utilization: 0.2 }, gc: { count: 3, pause_ms: 30 } },
    });
    const now = Date.now();
    const res = await ctx.app.inject({
      method: 'POST', url: '/api/v1/ingest/metrics', headers: { authorization: `Bearer ${token}` },
      payload: { events: [ev('api', 1, 'production', now - 120_000, 100e6), ev('api', 2, 'production', now - 110_000, 300e6), ev('api', 3, 'staging', now - 100_000, 50e6), ev('worker', 9, 'production', now - 90_000, 80e6)] },
    });
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json().rejected).toEqual([]);
    await drain(ctx);
    const r = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/runtime?environment=production`)).json().data;
    expect(r.services).toEqual([
      { service: 'api', instances: 2, lastSeen: expect.any(String) },
      { service: 'worker', instances: 1, lastSeen: expect.any(String) },
    ]);
    expect(r.instances.map((i: { pid: number }) => i.pid).sort()).toEqual([1, 2, 9]);
    const series = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/runtime/series?service=api&environment=production&from=${new Date(now - 600_000).toISOString()}`)).json().data;
    const pts = series.points.filter((p: { instances: number }) => p.instances);
    const total = pts.reduce((a: number, p: { instances: number }) => a + p.instances, 0);
    expect(total).toBe(2);
    expect(Math.max(...pts.map((p: { rssMax: number }) => p.rssMax))).toBe(300e6);
    // Wrong kind for the key type is still validated as METRIC data.
    const bad = await ctx.app.inject({ method: 'POST', url: '/api/v1/ingest/metrics', headers: { authorization: `Bearer ${token}` }, payload: { events: [{ ...ev('api', 1, 'production', now, 1), data: { kind: 'process' } }] } });
    expect(bad.json().rejected[0].reason).toMatch(/^invalid_data/);
  });
});
