import { randomUUID } from 'node:crypto';
import { coalesce } from '../../apps/worker/src/coalesce.ts';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SecretBox, createLogger } from '@moooni/shared';
import { SsrfGuard } from '@moooni/uptime';
import { NotificationSender } from '@moooni/notifications';
import { AlertEngine, AlertRunner, UptimeScheduler } from '@moooni/worker';
import { PASSWORD, call, createCtx, createProject, login, setupAdmin, type Ctx, type Session } from './helpers.ts';

let ctx: Ctx;
let s: Session;
let project: string;
let site: http.Server;
let hook: http.Server;
let siteUrl: string;
let hookUrl: string;
let failing = false;
let hookStatus = 200;
const hooks: { event: string; totalAlerts: number; incident: { id: string; title: string } }[] = [];
let runner: AlertRunner;
let sched: UptimeScheduler;
const logger = createLogger('test', 'silent');
const allow = ['127.0.0.1/32'];

const listen = async (srv: http.Server) => {
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  ctx = await createCtx({ UPTIME_ALLOW_CIDRS: '127.0.0.1/32' });
  site = http.createServer((_req, res) => (failing ? (res.writeHead(500), res.end('boom')) : res.end('ok')));
  hook = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      if (hookStatus === 200) hooks.push(JSON.parse(b));
      res.writeHead(hookStatus);
      res.end();
    });
  });
  siteUrl = await listen(site);
  hookUrl = await listen(hook);
  const deps = { prisma: ctx.s.prisma, metrics: ctx.s.infraMetrics, issues: ctx.s.issues, logs: ctx.s.logs, now: () => new Date() };
  runner = new AlertRunner(
    ctx.s.prisma,
    new AlertEngine(ctx.s.prisma, logger, { publicUrl: 'https://moooni.example.com', updateIntervalMs: 0 }),
    deps,
    new NotificationSender({ guard: new SsrfGuard({ allowCidrs: allow }) }),
    new SecretBox(ctx.config.encryptionKey!),
    logger,
    { channelPerMinute: 1000 },
  );
  sched = new UptimeScheduler(ctx.s.prisma, ctx.s.uptime, new SsrfGuard({ allowCidrs: allow }), logger, {
    concurrency: 100,
    perOrgConcurrency: 100,
    onStatusChange: (() => {
      const evaluate = coalesce((projectId: string) => runner.evaluateAll({ kinds: ['uptime_down'], projectId }));
      return (c: { monitor: { projectId: string } }) => evaluate(c.monitor.projectId);
    })(),
  });
});
afterAll(async () => {
  site.close();
  hook.close();
  await ctx.close();
});
beforeEach(async () => {
  await ctx.reset();
  s = await setupAdmin(ctx);
  project = await createProject(ctx, s);
  failing = false;
  hookStatus = 200;
  hooks.length = 0;
});

async function setup(rule: Record<string, unknown> = {}) {
  const ch = await call(ctx, s, 'POST', `/api/v1/organizations/${s.orgId}/channels`, { name: 'Ops hook', type: 'webhook', config: { url: `${hookUrl}/in`, secret: 'k' } });
  expect(ch.statusCode).toBe(201);
  const r = await call(ctx, s, 'POST', `/api/v1/projects/${project}/alert-rules`, { name: 'Site down', kind: 'uptime_down', channelIds: [ch.json().data.id], ...rule });
  expect(r.statusCode).toBe(201);
  return { channelId: ch.json().data.id as string, ruleId: r.json().data.id as string };
}
const monitor = async (name = 'Shop', extra: Record<string, unknown> = {}) =>
  (await call(ctx, s, 'POST', `/api/v1/projects/${project}/monitors`, { name, check: { kind: 'http', url: `${siteUrl}/` }, failureThreshold: 3, ...extra })).json().data.id as string;
const runAll = async () => {
  const ms = await ctx.s.prisma.uptimeMonitor.findMany({ where: { projectId: project, enabled: true } });
  await Promise.all(ms.map((m) => sched.run(m)));
};
const incidents = async (status = 'all') => (await call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/incidents?status=${status}`)).json().data;

describe('alerting', () => {
  it('notifies within seconds of a confirmed outage and when it recovers', async () => {
    await setup();
    await monitor();
    await runAll();
    failing = true;
    await runAll();
    await runAll();
    expect(await incidents()).toHaveLength(0);
    const t0 = Date.now();
    await runAll(); // third failure: threshold met
    await runner.deliver();
    expect(Date.now() - t0).toBeLessThan(30_000);
    expect(hooks.map((h) => h.event)).toEqual(['opened']);
    const [inc] = await incidents('active');
    expect(inc).toMatchObject({ status: 'OPEN', severity: 'critical', firing: 1, title: 'Site down: Shop' });
    const inApp = (await call(ctx, s, 'GET', '/api/v1/me/notifications')).json();
    expect(inApp.unread).toBe(1);

    failing = false;
    await runAll();
    await runner.deliver();
    expect(hooks.map((h) => h.event)).toEqual(['opened', 'resolved']);
    expect((await incidents())[0]).toMatchObject({ status: 'RESOLVED', firing: 0 });
    const detail = (await call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/incidents/${inc.id}`)).json().data;
    expect(detail.events.map((e: { type: string }) => e.type)).toEqual(['opened', 'alert_fired', 'notified', 'alert_resolved', 'resolved', 'notified']);
    expect(detail.deliveries.map((d: { status: string }) => d.status)).toEqual(['sent', 'sent']);
  });

  it('sends nothing for a single transient failure', async () => {
    await setup();
    await monitor();
    await runAll();
    failing = true;
    await runAll();
    failing = false;
    await runAll();
    await runner.evaluateAll();
    await runner.deliver();
    expect(await incidents()).toHaveLength(0);
    expect(hooks).toHaveLength(0);
  });

  it('groups 500 failing monitors into one incident with batched notifications', async () => {
    await setup();
    const data = Array.from({ length: 500 }, (_, i) => ({
      organizationId: s.orgId,
      projectId: project,
      name: `svc-${String(i).padStart(3, '0')}`,
      kind: 'http',
      config: { url: `${siteUrl}/${i}` },
      failureThreshold: 1,
    }));
    await ctx.s.prisma.uptimeMonitor.createMany({ data });
    await runAll();
    failing = true;
    await runAll();
    await runner.evaluateAll(); // the batched update for alerts that joined after "opened"
    while ((await runner.deliver()) > 0);
    const list = await incidents('active');
    expect(list).toHaveLength(1);
    expect(list[0].firing).toBe(500);
    expect(hooks.length).toBeLessThanOrEqual(2);
    expect(hooks[0]!.event).toBe('opened');
    expect(Math.max(...hooks.map((h) => h.totalAlerts))).toBe(500);
    // Dispatch must stay within 30 s (Phase 5 acceptance); per-change evaluation without coalescing took ~85 s here.
  }, 30_000);

  it('suppresses notifications during maintenance and sends them when it ends', async () => {
    await setup();
    const id = await monitor('Shop', { failureThreshold: 1 });
    const mw = await call(ctx, s, 'POST', `/api/v1/projects/${project}/maintenance`, { name: 'Deploy', startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString(), monitorIds: [id] });
    await runAll();
    failing = true;
    await runAll();
    await runner.evaluateAll();
    await runner.deliver();
    expect(hooks).toHaveLength(0);
    const detail = (await call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/incidents/${(await incidents())[0].id}`)).json().data;
    expect(detail.events.map((e: { type: string }) => e.type)).toContain('suppressed');
    await call(ctx, s, 'DELETE', `/api/v1/projects/${project}/maintenance/${mw.json().data.id}`);
    await runner.evaluateAll();
    await runner.deliver();
    expect(hooks.map((h) => h.event)).toEqual(['opened']);
  });

  it('retries failed deliveries with backoff', async () => {
    await setup();
    await monitor('Shop', { failureThreshold: 1 });
    await runAll();
    failing = true;
    hookStatus = 503;
    await runAll();
    await runner.deliver();
    let [d] = await ctx.s.prisma.notificationDelivery.findMany();
    expect(d).toMatchObject({ status: 'pending', attempts: 1, lastError: expect.stringMatching(/^HTTP 503/) });
    expect(d!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 50_000);
    hookStatus = 200;
    await ctx.s.prisma.notificationDelivery.update({ where: { id: d!.id }, data: { nextAttemptAt: new Date() } });
    await runner.deliver();
    [d] = await ctx.s.prisma.notificationDelivery.findMany();
    expect(d).toMatchObject({ status: 'sent', attempts: 2 });
    expect(hooks).toHaveLength(1);
  });

  it('acknowledges and resolves incidents by hand; resolving re-fires a condition that persists', async () => {
    await setup();
    await monitor('Shop', { failureThreshold: 1 });
    await runAll();
    failing = true;
    await runAll();
    const [inc] = await incidents('active');
    const url = `/api/v1/organizations/${s.orgId}/incidents/${inc.id}`;
    expect((await call(ctx, s, 'POST', `${url}/status`, { status: 'ACKNOWLEDGED' })).json().data).toMatchObject({ status: 'ACKNOWLEDGED', acknowledgedAt: expect.any(String) });
    expect((await call(ctx, s, 'POST', `${url}/comments`, { text: 'Looking into it' })).statusCode).toBe(204);
    expect((await call(ctx, s, 'POST', `${url}/assign`, { userId: s.userId })).json().data.assignee).toMatchObject({ id: s.userId });
    expect((await call(ctx, s, 'POST', `${url}/status`, { status: 'RESOLVED' })).json().data.status).toBe('RESOLVED');
    expect((await call(ctx, s, 'POST', `${url}/status`, { status: 'OPEN' })).statusCode).toBe(409);
    await runner.evaluateAll(); // still down → a new incident
    expect(await incidents('active')).toHaveLength(1);
    expect((await incidents('active'))[0].id).not.toBe(inc.id);
  });

  it('evaluates infrastructure rules: server offline and host metric thresholds', async () => {
    const org = s.orgId;
    await ctx.s.prisma.server.createMany({
      data: [
        { organizationId: org, projectId: project, hostId: 'web-1', hostname: 'web-1', lastSeenAt: new Date(), intervalSec: 30, heartbeatSec: 60 },
        { organizationId: org, projectId: project, hostId: 'db-1', hostname: 'db-1', lastSeenAt: new Date(Date.now() - 10 * 60_000), intervalSec: 30, heartbeatSec: 60 },
      ],
    });
    const now = Date.now();
    // Samples straight into the configured MetricStore (PostgreSQL or ClickHouse).
    await ctx.s.infraMetrics.insert(
      [0, 1, 2].map((i) => ({
        eventId: randomUUID(), eventType: 'METRIC', organizationId: org, projectId: project, applicationId: null, ts: now - i * 30_000,
        receivedAt: now, severity: null, service: null, environment: null, release: null, hostId: 'web-1', containerId: null, sessionId: null,
        requestId: null, traceId: null, spanId: null, attributes: {},
        data: { kind: 'host', cpu: { usage_pct: 97 }, mem: { used_pct: 40 }, load: { l1: 1 }, disks: [{ used_pct: 50 }], disk_io: [], net: [], processes: 0, uptime_sec: 0 },
      })) as never,
    );
    await call(ctx, s, 'POST', `/api/v1/projects/${project}/alert-rules`, { name: 'Server offline', kind: 'server_offline' });
    await call(ctx, s, 'POST', `/api/v1/projects/${project}/alert-rules`, { name: 'High CPU', kind: 'host_metric', severity: 'warning', config: { metric: 'cpu', threshold: 90, minutes: 5 } });
    await runner.evaluateAll();
    const firing = await ctx.s.prisma.alertState.findMany({ where: { status: 'firing' }, orderBy: { dedupKey: 'asc' } });
    expect(firing.map((f) => [f.dedupKey, f.message])).toEqual([
      ['host:db-1', 'no data for 10 min'],
      ['host:web-1:cpu', 'CPU 97.0 % (> 90.0 %)'],
    ]);
    expect(await incidents('active')).toHaveLength(2); // grouped per rule by default
  });

  it('limits channel tests to 10 a minute per user', async () => {
    const { channelId } = await setup();
    const test = () => call(ctx, s, 'POST', `/api/v1/organizations/${s.orgId}/channels/${channelId}/test`);
    for (let i = 0; i < 10; i++) expect((await test()).statusCode, `call ${i + 1}`).toBe(200);
    expect((await test()).statusCode).toBe(429);
  });

  it('enforces permissions and keeps channel secrets out of responses', async () => {
    const { channelId } = await setup();
    const list = (await call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/channels`)).json().data;
    expect(list[0]).toMatchObject({ id: channelId, summary: `${new URL(hookUrl).host} (signed)` });
    expect(JSON.stringify(list)).not.toContain('"k"');
    const bad = await call(ctx, s, 'POST', `/api/v1/organizations/${s.orgId}/channels`, { name: 'x', type: 'slack', config: { webhookUrl: 'nope' } });
    expect(bad.statusCode).toBe(400);
    const test = await call(ctx, s, 'POST', `/api/v1/organizations/${s.orgId}/channels/${channelId}/test`);
    expect(test.json().data).toEqual({ ok: true, error: null });
    expect(hooks[0]!.event).toBe('test');
    // A viewer can read incidents but not manage rules or channels.
    await call(ctx, s, 'POST', `/api/v1/organizations/${s.orgId}/members`, { email: 'viewer@example.com', name: 'V', role: 'VIEWER', password: PASSWORD });
    const v = await login(ctx, 'viewer@example.com');
    expect((await call(ctx, v, 'GET', `/api/v1/organizations/${s.orgId}/incidents`)).statusCode).toBe(200);
    expect((await call(ctx, v, 'POST', `/api/v1/projects/${project}/alert-rules`, { name: 'x', kind: 'uptime_down' })).statusCode).toBe(403);
    expect((await call(ctx, v, 'DELETE', `/api/v1/organizations/${s.orgId}/channels/${channelId}`)).statusCode).toBe(403);
  });
});
