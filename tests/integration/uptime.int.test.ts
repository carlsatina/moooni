import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '@moooni/shared';
import { SsrfGuard } from '@moooni/uptime';
import { UptimeScheduler, type StatusChange } from '@moooni/worker';
import { call, createCtx, createProject, setupAdmin, type Ctx, type Session, telemetryRows } from './helpers.ts';

let ctx: Ctx;
let s: Session;
let project: string;
let server: http.Server;
let base: string;
let failing = false;
const changes: StatusChange[] = [];
let sched: UptimeScheduler;

beforeAll(async () => {
  // The local test server plays a public site: 127.0.0.1 is allowed explicitly, all other private ranges stay denied.
  ctx = await createCtx({ UPTIME_ALLOW_CIDRS: '127.0.0.1/32' });
  server = http.createServer((req, res) => {
    if (failing) return (res.writeHead(503), res.end('maintenance'));
    res.end('<h1>Shop is open</h1>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  sched = new UptimeScheduler(ctx.s.prisma, ctx.s.uptime, new SsrfGuard({ allowCidrs: ['127.0.0.1/32'] }), createLogger('test', 'silent'), {
    concurrency: 50,
    perOrgConcurrency: 50,
    onStatusChange: async (c) => void changes.push(c),
  });
});
afterAll(async () => {
  server.close();
  await ctx.close();
});
beforeEach(async () => {
  await ctx.reset();
  s = await setupAdmin(ctx);
  project = await createProject(ctx, s);
  failing = false;
  changes.length = 0;
});

const create = async (body: Record<string, unknown>) => call(ctx, s, 'POST', `/api/v1/projects/${project}/monitors`, body);
const monitor = async (id: string) => (await ctx.s.prisma.uptimeMonitor.findUniqueOrThrow({ where: { id } }));

describe('uptime monitors', () => {
  it('runs checks, keeps status and serves the list with recent checks', async () => {
    const r = await create({ name: 'Shop', check: { kind: 'http', url: `${base}/`, keyword: 'open' } });
    expect(r.statusCode).toBe(201);
    const id = r.json().data.id;
    expect(await sched.tick()).toBe(1);
    await sched.idle();
    expect(await sched.tick()).toBe(0); // rescheduled: not due again yet
    const m = await monitor(id);
    expect(m.status).toBe('up');
    expect(m.nextRunAt.getTime()).toBeGreaterThan(Date.now() + 50_000);
    const list = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/monitors`)).json().data;
    expect(list[0]).toMatchObject({ name: 'Shop', status: 'up', lastStatusCode: 200, uptime24h: 100 });
    expect(list[0].recent).toHaveLength(1);
    expect(changes).toEqual([]); // the first "up" is not an alert
  });

  it('confirms an outage only after the failure threshold, then recovers', async () => {
    const id = (await create({ name: 'Shop', check: { kind: 'http', url: `${base}/` }, failureThreshold: 3 })).json().data.id;
    await sched.run(await monitor(id));
    failing = true;
    await sched.run(await monitor(id)); // transient failure
    expect((await monitor(id)).status).toBe('pending');
    failing = false;
    await sched.run(await monitor(id));
    expect((await monitor(id)).status).toBe('up');
    expect(changes).toEqual([]); // no alert for a single transient failure

    failing = true;
    for (let i = 0; i < 3; i++) await sched.run(await monitor(id));
    const down = await monitor(id);
    expect(down).toMatchObject({ status: 'down', consecutiveFailures: 3, lastError: 'unexpected status 503', lastStatusCode: 503 });
    // While failing, the retry interval (20 s) is used instead of the 60 s interval.
    expect(down.nextRunAt.getTime() - Date.now()).toBeLessThan(21_000);
    expect(changes.map((c) => c.status)).toEqual(['down']);
    failing = false;
    await sched.run(await monitor(id));
    expect(changes.map((c) => c.status)).toEqual(['down', 'up']);
    const outages = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/monitors/${id}/outages`)).json().data;
    expect(outages).toHaveLength(1);
    expect(outages[0]).toMatchObject({ error: 'unexpected status 503' });
    expect(outages[0].to).not.toBeNull();
    // Query parameters next to the time range are honoured (failures only, limit).
    const failed = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/monitors/${id}/checks?failures=true`)).json().data;
    expect(failed).toHaveLength(4);
    expect(failed.every((c: { ok: boolean }) => !c.ok)).toBe(true);
    expect((await call(ctx, s, 'GET', `/api/v1/projects/${project}/monitors/${id}/checks?limit=2`)).json().data).toHaveLength(2);
  });

  it('refuses private targets when a monitor is created', async () => {
    for (const url of ['http://169.254.169.254/latest/meta-data', 'http://10.0.0.5/', 'http://[::1]/']) {
      const r = await create({ name: 'x', check: { kind: 'http', url } });
      expect(r.statusCode, url).toBe(400);
      expect(r.json().error.message).toMatch(/not allowed/);
    }
    expect((await create({ name: 'x', check: { kind: 'tcp', host: '192.168.1.1', port: 22 } })).statusCode).toBe(400);
    expect((await create({ name: 'x', check: { kind: 'http', url: 'ftp://example.com/' } })).statusCode).toBe(400);
    const test = await call(ctx, s, 'POST', `/api/v1/projects/${project}/monitors/test`, { check: { kind: 'http', url: 'http://127.0.0.2/' } });
    expect(test.json().data).toMatchObject({ ok: false, error: expect.stringMatching(/not allowed/) });
  });

  it('computes time-weighted availability, excluding maintenance and paused time', async () => {
    const id = (await create({ name: 'Shop', check: { kind: 'http', url: `${base}/` } })).json().data.id;
    const scope = { organizationId: s.orgId, projectId: project };
    const h = 3_600_000;
    const t = Date.now();
    await ctx.s.uptime.recordStatus(scope, id, new Date(t - 10 * h), 'up', null);
    await ctx.s.uptime.recordStatus(scope, id, new Date(t - 6 * h), 'down', 'timed out');
    await ctx.s.uptime.recordStatus(scope, id, new Date(t - 5 * h), 'up', null);
    const report = async () => (await call(ctx, s, 'GET', `/api/v1/projects/${project}/uptime/report?from=${new Date(t - 10 * h).toISOString()}&to=${new Date(t).toISOString()}`)).json().data[0];
    expect(await report()).toMatchObject({ uptimePct: 90, downtimeSec: 3600, outages: 1 });
    // A maintenance window over the outage removes it from the SLA.
    const mw = await call(ctx, s, 'POST', `/api/v1/projects/${project}/maintenance`, {
      name: 'DB upgrade', startsAt: new Date(t - 6.5 * h).toISOString(), endsAt: new Date(t - 4.5 * h).toISOString(), monitorIds: [id],
    });
    expect(mw.statusCode).toBe(201);
    expect(await report()).toMatchObject({ uptimePct: 100, downtimeSec: 0 });
    // Pausing stops checks and excludes the paused time.
    const p = await call(ctx, s, 'PATCH', `/api/v1/projects/${project}/monitors/${id}`, { enabled: false });
    expect(p.json().data.status).toBe('paused');
    expect(await sched.tick()).toBe(0);
  });

  it('shares due monitors between schedulers without running one twice', async () => {
    for (let i = 0; i < 20; i++) await create({ name: `m${i}`, check: { kind: 'http', url: `${base}/` } });
    const other = new UptimeScheduler(ctx.s.prisma, ctx.s.uptime, new SsrfGuard({ allowCidrs: ['127.0.0.1/32'] }), createLogger('test', 'silent'), {
      concurrency: 50,
      perOrgConcurrency: 50,
    });
    const [a, b] = await Promise.all([sched.tick(), other.tick()]);
    await Promise.all([sched.idle(), other.idle()]);
    expect(a + b).toBe(20);
    const results = await telemetryRows(ctx, 'uptime_results');
    expect({ n: results.length, d: new Set(results.map((r) => r.monitor_id)).size }).toEqual({ n: 20, d: 20 });
  });
});
