import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PASSWORD, call, createCtx, createKey, createProject, drain, ingest, login, setupAdmin, telemetryRows, type Ctx, type Session } from './helpers.ts';

let ctx: Ctx;
let s: Session;
let project: string;
let agentKey: string;
beforeAll(async () => {
  ctx = await createCtx();
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  s = await setupAdmin(ctx);
  project = await createProject(ctx, s);
  agentKey = (await createKey(ctx, s, { type: 'AGENT', projectId: project, rateLimitPerSec: 10_000 })).token;
});

const inventory = {
  hostname: 'web-1', os: 'linux', platform: 'ubuntu', platform_version: '24.04', kernel: '6.8.0', arch: 'x86_64',
  cpu_model: 'AMD EPYC', cores: 4, mem_total: 8e9, boot_time: 1_764_000_000,
};
const heartbeat = (ts: number, extra: Record<string, unknown> = {}, hostId = 'host-a') => ({
  event_type: 'HEARTBEAT', event_id: randomUUID(), timestamp: new Date(ts).toISOString(), host_id: hostId, environment: 'production',
  data: { agent_version: '0.1.0', interval_sec: 30, heartbeat_sec: 60, inventory, docker: { enabled: true, available: true }, buffer: { batches: 0, bytes: 0, dropped: 0 }, ...extra },
});
const hostMetric = (ts: number, cpu: number, hostId = 'host-a') => ({
  event_type: 'METRIC', event_id: randomUUID(), timestamp: new Date(ts).toISOString(), host_id: hostId,
  data: {
    kind: 'host',
    cpu: { usage_pct: cpu, user_pct: cpu / 2, system_pct: cpu / 2, iowait_pct: 0, steal_pct: 0, cores: 4 },
    load: { l1: 0.5, l5: 0.4, l15: 0.3 },
    mem: { total: 8e9, used: 2e9, available: 6e9, used_pct: 25, swap_total: 0, swap_used: 0 },
    disks: [{ mount: '/', device: '/dev/sda1', fstype: 'ext4', total: 1e11, used: 4e10, used_pct: 40, inodes_used_pct: 5 }],
    disk_io: [{ device: 'sda', read_bps: 100, write_bps: 200, read_iops: 1, write_iops: 2 }],
    net: [{ iface: 'eth0', rx_bps: 1000, tx_bps: 500, rx_errors: 0, tx_errors: 0 }],
    temps: [{ sensor: 'cpu_thermal', celsius: 48.5 }],
    processes: 120,
    uptime_sec: 3600,
  },
});
const container = (id: string, name: string, state: string, cpu = 5) => ({
  id, name, image: 'nginx:1.27', state, restarts: 1, started_at: '2026-12-01T00:00:00Z', compose_project: 'shop', compose_service: name,
  ...(state === 'running' ? { health: 'healthy' } : {}),
  cpu_pct: cpu, mem_used: 50e6, mem_limit: 1e9, mem_pct: 5, net_rx_bps: 10, net_tx_bps: 20, blk_read_bps: 0, blk_write_bps: 0,
});
const containerMetric = (ts: number, containers: unknown[], hostId = 'host-a') => ({
  event_type: 'METRIC', event_id: randomUUID(), timestamp: new Date(ts).toISOString(), host_id: hostId,
  data: { kind: 'containers', docker_version: '27.1.0', containers },
});

describe('infrastructure ingestion and registry', () => {
  it('registers a server from heartbeats and serves latest metrics, containers and series', async () => {
    const now = Date.now();
    expect((await ingest(ctx, agentKey, [heartbeat(now - 60_000)], { path: 'heartbeat' })).statusCode).toBe(202);
    const r = await ingest(ctx, agentKey, [hostMetric(now - 60_000, 10), hostMetric(now - 30_000, 30),
      containerMetric(now - 30_000, [container('c1', 'web', 'running', 12), container('c2', 'worker', 'exited')])], { path: 'metrics' });
    expect(r.statusCode).toBe(202);
    expect(r.json().accepted).toBe(3);
    await drain(ctx);

    const list = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers`)).json().data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      hostId: 'host-a', hostname: 'web-1', environment: 'production', status: 'online', platform: 'ubuntu', cores: 4, memTotal: 8e9,
      agentVersion: '0.1.0', dockerAvailable: true, containers: { running: 1, total: 2 },
    });
    expect(list[0].latest).toMatchObject({ cpuPct: 30, memPct: 25, diskUsedPct: 40, netRxBps: 1000, processes: 120 });

    const detail = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers/${list[0].id}`)).json().data;
    expect(detail.disks[0]).toMatchObject({ mount: '/', used_pct: 40 });
    expect(detail.temps[0]).toMatchObject({ celsius: 48.5 });
    expect(detail.containerList.map((c: { name: string; state: string; current: boolean }) => [c.name, c.state, c.current])).toEqual([
      ['web', 'running', true],
      ['worker', 'exited', true],
    ]);
    const web = detail.containerList[0];
    expect(web).toMatchObject({ composeProject: 'shop', health: 'healthy', restarts: 1, latest: { cpuPct: 12 } });

    const series = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers/${list[0].id}/metrics?from=${new Date(now - 3_600_000).toISOString()}`)).json().data;
    expect(series.source).toBe('raw');
    expect(series.stepSeconds).toBe(60);
    const cpu = series.points.map((p: { cpu: number }) => p.cpu);
    expect(cpu.reduce((a: number, b: number) => a + b, 0) / cpu.length).toBeGreaterThan(0);
    expect(Math.max(...series.points.map((p: { cpuMax: number }) => p.cpuMax))).toBe(30);

    const cs = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers/${list[0].id}/containers/${web.id}/metrics`)).json().data;
    expect(cs.points.at(-1)).toMatchObject({ cpu: 12, memUsed: 50e6 });
  });

  it('marks removed containers and keeps their lifetime on the host', async () => {
    const now = Date.now();
    await ingest(ctx, agentKey, [containerMetric(now - 120_000, [container('old1', 'api', 'running')]),
      containerMetric(now - 30_000, [container('new2', 'api', 'running')])], { path: 'metrics' });
    await drain(ctx);
    const [srv] = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers`)).json().data;
    expect(srv.hostname).toBe('host-a'); // registered by metrics alone, before any heartbeat
    expect(srv.status).toBe('online');
    expect(srv.lastSeenAt).toBe(new Date(now - 30_000).toISOString());
    expect(srv.firstSeenAt).toBe(new Date(now - 120_000).toISOString());
    const d = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers/${srv.id}`)).json().data;
    expect(d.containerList.map((c: { containerId: string; state: string }) => [c.containerId, c.state])).toEqual([
      ['new2', 'running'],
      ['old1', 'removed'],
    ]);
    expect(d.containers).toEqual({ running: 1, total: 1 });
  });

  it('keeps the last run\'s exit code, out-of-memory kill and finish time of stopped containers (agent 0.1.2+)', async () => {
    const now = Date.now();
    const finished = new Date(now - 3_600_000).toISOString();
    const exited = (id: string, extra: object) => ({ ...container(id, id, 'exited', 0), ...extra });
    await ingest(ctx, agentKey, [containerMetric(now - 60_000, [
      exited('job', { exit_code: 1, finished_at: finished }),
      exited('oom', { exit_code: 137, oom_killed: true, finished_at: finished }),
      exited('never', { exit_code: 0, finished_at: '0001-01-01T00:00:00Z' }), // Docker's "never"
      container('legacy', 'legacy', 'exited'), // an older agent: no outcome fields
      container('web', 'web', 'running'),
    ])], { path: 'metrics' });
    await drain(ctx);
    const [srv] = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers`)).json().data;
    const byId = async () =>
      Object.fromEntries(
        (await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers/${srv.id}`)).json().data.containerList.map(
          (c: { containerId: string; exitCode: number | null; oomKilled: boolean; finishedAt: string | null }) => [c.containerId, [c.exitCode, c.oomKilled, c.finishedAt]],
        ),
      );
    expect(await byId()).toEqual({
      job: [1, false, finished],
      oom: [137, true, finished],
      never: [0, false, null],
      legacy: [null, false, null],
      web: [null, false, null],
    });
    // The job runs again: while running it has no last outcome; an older replayed sample does not bring it back.
    await ingest(ctx, agentKey, [containerMetric(now - 30_000, [container('job', 'job', 'running')])], { path: 'metrics' });
    await ingest(ctx, agentKey, [containerMetric(now - 90_000, [exited('job', { exit_code: 1, finished_at: finished })])], { path: 'metrics' });
    await drain(ctx);
    expect((await byId()).job).toEqual([null, false, null]);
  });

  it('does not let a replayed older heartbeat overwrite newer inventory, and dedups samples', async () => {
    const now = Date.now();
    const m = hostMetric(now - 10_000, 50);
    await ingest(ctx, agentKey, [heartbeat(now - 10_000, { agent_version: '0.2.0' }), m], { path: 'events' });
    await drain(ctx);
    // Agent backfill after an outage: older heartbeat and the same metric event again.
    await ingest(ctx, agentKey, [heartbeat(now - 3_600_000, { agent_version: '0.1.0' }), m], { path: 'events' });
    await drain(ctx);
    const [srv] = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers`)).json().data;
    expect(srv.agentVersion).toBe('0.2.0');
    expect(srv.firstSeenAt).toBe(new Date(now - 3_600_000).toISOString());
    expect(await telemetryRows(ctx, 'metrics_host')).toHaveLength(1);
  });

  it('validates infrastructure events and key permissions', async () => {
    const noHost = { ...hostMetric(Date.now(), 1), host_id: undefined };
    const bad = { ...hostMetric(Date.now(), 1), data: { kind: 'host', cpu: 'high' } };
    const r = (await ingest(ctx, agentKey, [noHost, bad], { path: 'metrics' })).json();
    expect(r.rejected.map((x: { reason: string }) => x.reason.split(':')[0])).toEqual(['host_id_required', 'invalid_data']);
    // Heartbeats are not metrics.
    expect((await ingest(ctx, agentKey, [heartbeat(Date.now())], { path: 'metrics' })).json().rejected[0].reason).toBe(
      'event_type_not_allowed_for_key_or_endpoint',
    );
    const browser = (await createKey(ctx, s, { type: 'BROWSER_INGEST', projectId: project, allowedOrigins: ['https://x.test'] })).token;
    const b = await ingest(ctx, browser, [hostMetric(Date.now(), 1)], { headers: { origin: 'https://x.test' } });
    expect(b.json().rejected[0].reason).toBe('event_type_not_allowed_for_key_or_endpoint');
  });

  it('serves long ranges from hourly rollups, merged with raw recent hours', async () => {
    const hour = 3_600_000;
    const h0 = Math.floor(Date.now() / hour) * hour;
    const events = [];
    for (let h = 5; h >= 0; h--) for (const m of [5, 35]) events.push(hostMetric(h0 - h * hour + m * 60_000, h * 10 + (m === 5 ? 0 : 10)));
    await ingest(ctx, agentKey, events.filter((e) => Date.parse(e.timestamp) < Date.now()), { path: 'metrics' });
    await drain(ctx);
    await ctx.maintenance.metricRollups();
    expect((await telemetryRows(ctx, 'metrics_host_1h')).length).toBeGreaterThanOrEqual(4);
    const [srv] = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers`)).json().data;
    const from = new Date(h0 - 6 * hour).toISOString();
    const series = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers/${srv.id}/metrics?from=${from}&to=${new Date().toISOString()}`)).json().data;
    // 6 h at ≤300 points → 1-minute buckets, raw.
    expect(series.source).toBe('raw');
    const week = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers/${srv.id}/metrics?from=${new Date(h0 - 7 * 86_400_000).toISOString()}`)).json().data;
    expect(week.source).toBe('hybrid');
    expect(week.stepSeconds).toBe(3600);
    // Hour h0-5h: samples 50 and 60 → avg 55, max 60 (from the rollup).
    const p = week.points.find((x: { ts: string }) => x.ts === new Date(h0 - 5 * hour).toISOString());
    expect(p).toMatchObject({ cpu: 55, cpuMax: 60 });
    // Same values whether read raw or from the rollup.
    const raw5 = series.points.filter((x: { ts: string }) => Date.parse(x.ts) >= h0 - 5 * hour && Date.parse(x.ts) < h0 - 4 * hour);
    expect(raw5.map((x: { cpu: number }) => x.cpu).sort()).toEqual([50, 60]);
  });

  it('isolates tenants and lets managers remove a server', async () => {
    await ingest(ctx, agentKey, [heartbeat(Date.now())], { path: 'heartbeat' });
    await drain(ctx);
    const [srv] = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers`)).json().data;
    const orgB = (await call(ctx, s, 'POST', '/api/v1/organizations', { name: 'Beta' })).json().data.id;
    await call(ctx, s, 'POST', `/api/v1/organizations/${orgB}/members`, { email: 'bob@example.com', name: 'Bob', password: PASSWORD, role: 'ORGANIZATION_OWNER' });
    const bob = await login(ctx, 'bob@example.com');
    const projB = await createProject(ctx, s, orgB, 'B');
    expect((await call(ctx, bob, 'GET', `/api/v1/projects/${project}/servers`)).statusCode).toBe(404);
    expect((await call(ctx, bob, 'GET', `/api/v1/projects/${project}/servers/${srv.id}`)).statusCode).toBe(404);
    expect((await call(ctx, bob, 'GET', `/api/v1/projects/${projB}/servers/${srv.id}`)).statusCode).toBe(404);
    expect((await call(ctx, bob, 'GET', `/api/v1/projects/${projB}/servers`)).json().data).toEqual([]);
    expect((await call(ctx, s, 'DELETE', `/api/v1/projects/${project}/servers/${srv.id}`)).statusCode).toBe(204);
    expect((await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers`)).json().data).toEqual([]);
  });
});
