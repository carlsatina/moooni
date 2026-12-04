import { randomUUID, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { call, createCtx, createKey, createProject, drain, ingest, setupAdmin, type Ctx, type Session } from './helpers.ts';

/**
 * PLAN §7 Phase 7 acceptance: the correlation timeline of a seeded incident shows all related signals (incident
 * history, uptime outage, new issue, error-log burst, latency and failures, host saturation), and quiet signals stay
 * off it. Runs on both storage engines.
 */
let ctx: Ctx;
let s: Session;
let project: string;
let incidentId: string;
let monitorId: string;
const MIN = 60_000;
const now = Date.now();
const opened = now - 20 * MIN;
const at = (m: number) => new Date(opened + m * MIN).toISOString();
const hex = (n: number) => randomBytes(n).toString('hex');

const log = (ts: number, severity: string, message: string, hostId = 'web-1') => ({
  event_type: 'LOG', event_id: randomUUID(), timestamp: new Date(ts).toISOString(), severity, service: 'api', host_id: hostId, data: { message },
});
const tx = (ts: number, duration: number, status = 'ok') => ({
  event_type: 'TRANSACTION', event_id: randomUUID(), timestamp: new Date(ts).toISOString(), trace_id: hex(16), span_id: hex(8), service: 'api',
  data: { name: 'POST /checkout', op: 'http.server', duration_ms: duration, status, http: { method: 'POST', status_code: status === 'ok' ? 200 : 500 } },
});
const host = (ts: number, cpu: number) => ({
  event_type: 'METRIC', event_id: randomUUID(), timestamp: new Date(ts).toISOString(), host_id: 'web-1',
  data: {
    kind: 'host',
    cpu: { usage_pct: cpu, user_pct: cpu / 2, system_pct: cpu / 2, iowait_pct: 0, steal_pct: 0, cores: 4 },
    load: { l1: 1, l5: 1, l15: 1 },
    mem: { total: 8e9, used: 2e9, available: 6e9, used_pct: 25, swap_total: 0, swap_used: 0 },
    disks: [{ mount: '/', device: '/dev/sda1', fstype: 'ext4', total: 1e11, used: 4e10, used_pct: 40, inodes_used_pct: 5 }],
    disk_io: [], net: [], processes: 100, uptime_sec: 3600,
  },
});

beforeAll(async () => {
  ctx = await createCtx();
  await ctx.reset();
  s = await setupAdmin(ctx);
  project = await createProject(ctx, s);
  const server = (await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project, rateLimitPerSec: 10_000 })).token;
  const agent = (await createKey(ctx, s, { type: 'AGENT', projectId: project, rateLimitPerSec: 10_000 })).token;

  const logs = [];
  // Baseline (the 35 minutes before the window): a couple of error logs, normal latency, idle host.
  for (let m = -60; m < -30; m += 10) logs.push(log(opened + m * MIN, 'ERROR', 'retrying cache connection'));
  for (let i = 0; i < 40; i++) logs.push(log(opened - 4 * MIN + i * 1000, 'ERROR', 'payment provider timeout')); // burst
  logs.push(log(opened - 3 * MIN, 'INFO', 'request completed'));
  const txs = [];
  for (let m = -60; m < -5; m++) txs.push(tx(opened + m * MIN, 80 + (m % 5)));
  for (let m = -3; m < 10; m++) for (let k = 0; k < 6; k++) txs.push(tx(opened + m * MIN + k * 5000, 900, k < 2 ? 'internal_error' : 'ok'));
  const metrics = [];
  for (let m = -60; m < 15; m++) metrics.push(host(opened + m * MIN, m >= -2 && m < 5 ? 97 : 20));
  const error = {
    event_type: 'ERROR', event_id: randomUUID(), timestamp: at(-3), service: 'api', host_id: 'web-1',
    data: { exceptions: [{ type: 'GatewayTimeout', value: 'payment provider did not answer', stacktrace: { frames: [{ function: 'charge', filename: 'pay.ts', lineno: 9 }] } }] },
  };
  for (const [key, events, path] of [[server, logs, 'logs'], [server, txs, 'traces'], [server, [error], 'errors'], [agent, metrics, 'metrics']] as const) {
    const r = await ingest(ctx, key, events as unknown[], { path });
    expect(r.statusCode, r.body).toBe(202);
    expect(r.json().rejected).toEqual([]);
  }
  await drain(ctx);

  // Uptime: the checkout monitor went down 2 minutes before the incident and recovered 8 minutes after.
  const m = await ctx.s.prisma.uptimeMonitor.create({
    data: { organizationId: s.orgId, projectId: project, name: 'Checkout', kind: 'http', config: { url: 'https://shop.test/checkout' }, intervalSec: 60 },
  });
  monitorId = m.id;
  const scope = { organizationId: s.orgId, projectId: project };
  await ctx.s.uptime.recordStatus(scope, m.id, new Date(opened - 60 * MIN), 'up', null);
  await ctx.s.uptime.recordStatus(scope, m.id, new Date(opened - 2 * MIN), 'down', 'HTTP 502');
  await ctx.s.uptime.recordStatus(scope, m.id, new Date(opened + 8 * MIN), 'up', null);
  // A quiet second monitor: never on the timeline.
  await ctx.s.prisma.uptimeMonitor.create({ data: { organizationId: s.orgId, projectId: project, name: 'Docs', kind: 'http', config: { url: 'https://docs.test' }, intervalSec: 60 } });

  // The incident: alerts for the monitor and the host's CPU.
  const rule = await ctx.s.prisma.alertRule.create({ data: { organizationId: s.orgId, projectId: project, name: 'Checkout down', kind: 'uptime_down', severity: 'critical' } });
  const inc = await ctx.s.prisma.incident.create({
    data: { organizationId: s.orgId, projectId: project, title: 'Checkout down', severity: 'critical', groupKey: `p:${project}`, ruleIds: [rule.id], openedAt: new Date(opened), lastAlertAt: new Date(opened) },
  });
  incidentId = inc.id;
  await ctx.s.prisma.alertState.createMany({
    data: [
      { ruleId: rule.id, dedupKey: `monitor:${m.id}`, status: 'firing', label: 'Checkout', firedAt: new Date(opened), incidentId: inc.id },
      { ruleId: rule.id, dedupKey: 'host:web-1:cpu', status: 'firing', label: 'web-1', firedAt: new Date(opened), incidentId: inc.id },
    ],
  });
  await ctx.s.prisma.incidentEvent.createMany({
    data: [
      { incidentId: inc.id, ts: new Date(opened), type: 'opened', data: {} },
      { incidentId: inc.id, ts: new Date(opened), type: 'alert_fired', data: { rule: 'Checkout down', key: `monitor:${m.id}`, label: 'Checkout' } },
    ],
  });
});
afterAll(() => ctx.close());

describe('incident correlation timeline', () => {
  it('shows every related signal of the seeded incident, in time order', async () => {
    const r = await call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/incidents/${incidentId}/correlation`);
    expect(r.statusCode, r.body).toBe(200);
    const c = r.json().data;
    expect(c.scope).toEqual({ hostIds: ['web-1'], monitorIds: [monitorId], issueIds: [] });
    expect(c.window.from).toBe(new Date(opened - 30 * MIN).toISOString());

    const kinds = new Set(c.items.map((i: { kind: string }) => i.kind));
    expect([...kinds].sort()).toEqual(['error', 'incident', 'infrastructure', 'log', 'performance', 'uptime']);
    const titles = c.items.map((i: { title: string }) => i.title);
    expect(titles).toEqual(expect.arrayContaining([
      'Incident opened', 'Checkout down', 'Checkout up again', 'New issue: GatewayTimeout: payment provider did not answer', 'CPU 97 % on web-1',
    ]));
    expect(titles.some((t: string) => t.startsWith('Error log burst'))).toBe(true);
    expect(titles.some((t: string) => t.startsWith('Latency up'))).toBe(true);
    expect(titles.some((t: string) => t.startsWith('Failed requests'))).toBe(true);
    expect(titles.join()).not.toContain('Docs'); // quiet monitor
    expect(c.items.find((i: { title: string }) => i.title === 'Checkout down').inScope).toBe(true);
    // Time order; the outage and the burst come before the incident opened.
    const ts = c.items.map((i: { ts: string }) => i.ts);
    expect(ts).toEqual([...ts].sort());
    expect(ts.indexOf(c.items.find((i: { title: string }) => i.title === 'Checkout down').ts)).toBeLessThan(titles.indexOf('Incident opened'));

    expect(c.signals.logs.errors).toBeGreaterThanOrEqual(40);
    expect(c.signals.logs.baselineErrors).toBeLessThan(5);
    expect(c.signals.errors.newIssues).toBe(1);
    expect(c.signals.performance.p95).toBeGreaterThan(c.signals.performance.baselineP95 * 5);
    expect(c.signals.uptime).toEqual([expect.objectContaining({ monitorId, name: 'Checkout', error: 'HTTP 502', durationSec: 600 })]);
    expect(c.signals.infrastructure).toEqual([expect.objectContaining({ hostId: 'web-1', cpuMax: 97 })]);
  });

  it('is scoped to the incident\'s organization', async () => {
    // A second organization the admin owns, and a member of only that one.
    const b = await call(ctx, s, 'POST', '/api/v1/organizations', { name: 'Beta' });
    expect(b.statusCode, b.body).toBe(201);
    const other = { ...s, orgId: b.json().data.id as string };
    const r = await call(ctx, other, 'GET', `/api/v1/organizations/${other.orgId}/incidents/${incidentId}/correlation`);
    expect(r.statusCode).toBe(404);
  });
});
