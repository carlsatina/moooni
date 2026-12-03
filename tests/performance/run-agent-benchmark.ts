/**
 * Agent resource + outage benchmark (Phase 4 acceptance):
 *   1. NORMAL_MIN (60) minutes of normal operation with the Docker module on: agent memory (cgroup usage minus page
 *      cache) and CPU (cgroup CPU time over wall time) must stay under 30 MB and 1 % of one core.
 *   2. OUTAGE_MIN (60) minutes with the server unreachable: the agent buffers to disk within its cap (nothing dropped).
 *   3. Recovery: the agent backfills; the stored series must have no gap.
 * Runs the real API + worker on a dedicated database (BENCH_DATABASE_URL, default …/moooni_bench_agent; recreated) and
 * the moooni-agent:dev image (docker build -t moooni-agent:dev agents/infrastructure-go). Writes a report to
 * tests/performance/reports/. On Docker Desktop (macOS) set E2E_AGENT_USER=0 (socket is root-only there).
 *   node tests/performance/run-agent-benchmark.ts
 */
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import setupDb from '../integration/global-setup.ts';

const NORMAL_MIN = Number(process.env.NORMAL_MIN ?? 60);
const OUTAGE_MIN = Number(process.env.OUTAGE_MIN ?? 60);
const RECOVER_MAX_MIN = Number(process.env.RECOVER_MAX_MIN ?? 15);
const INTERVAL = Number(process.env.AGENT_INTERVAL_SEC ?? 30);
process.env.TEST_DATABASE_URL = process.env.BENCH_DATABASE_URL ?? `postgresql://${process.env.USER}@localhost:5432/moooni_bench_agent`;
await setupDb();
const { call, createCtx, createKey, createProject, drain, setupAdmin } = await import('../integration/helpers.ts');

const ctx = await createCtx();
await ctx.app.listen({ port: 0, host: '127.0.0.1' });
const apiPort = (ctx.app.server.address() as net.AddressInfo).port;
let up = true;
const sockets = new Set<net.Socket>();
const proxy = net.createServer((c) => {
  if (!up) return c.destroy();
  const u = net.connect(apiPort, '127.0.0.1');
  sockets.add(c).add(u);
  c.pipe(u).pipe(c);
  const done = () => (sockets.delete(c), sockets.delete(u), c.destroy(), u.destroy());
  c.on('error', done).on('close', done);
  u.on('error', done).on('close', done);
});
await new Promise<void>((r) => proxy.listen(0, '0.0.0.0', r));
const proxyPort = (proxy.address() as net.AddressInfo).port;

const s = await setupAdmin(ctx);
const project = await createProject(ctx, s);
const { token } = await createKey(ctx, s, { type: 'AGENT', projectId: project });
const name = `moooni-agent-bench-${process.pid}`;
const agent = spawn('docker', [
  'run', '--rm', '--name', name, '-e', `MOOONI_URL=http://host.docker.internal:${proxyPort}`, '-e', `MOOONI_API_KEY=${token}`,
  '-e', `MOOONI_INTERVAL=${INTERVAL}s`, '-e', 'MOOONI_HOST_ID=bench-host', '-v', '/var/run/docker.sock:/var/run/docker.sock:ro',
  ...(process.env.E2E_AGENT_USER ? ['--user', process.env.E2E_AGENT_USER] : []), 'moooni-agent:dev',
], { stdio: ['ignore', 'ignore', 'inherit'] });

interface Stat { cpuNs: number; mem: number; at: number }
const stat = () =>
  new Promise<Stat>((resolve, reject) => {
    http
      .get({ socketPath: '/var/run/docker.sock', path: `/containers/${name}/stats?stream=false&one-shot=true` }, (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => {
          try {
            const j = JSON.parse(b);
            const ms = j.memory_stats ?? {};
            const cache = ms.stats?.inactive_file ?? ms.stats?.total_inactive_file ?? 0;
            resolve({ cpuNs: j.cpu_stats.cpu_usage.total_usage, mem: (ms.usage ?? 0) - cache, at: Date.now() });
          } catch (e) {
            reject(e);
          }
        });
      })
      .on('error', reject);
  });

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))] ?? 0;
const MB = 1024 * 1024;
async function phase(label: string, minutes: number) {
  const mems: number[] = [];
  const first = await stat();
  const end = Date.now() + minutes * 60_000;
  let last = first;
  while (Date.now() < end) {
    await drain(ctx);
    await sleep(15_000);
    last = await stat();
    mems.push(last.mem);
  }
  await drain(ctx);
  const cpuPct = ((last.cpuNs - first.cpuNs) / 1e6 / (last.at - first.at)) * 100;
  const r = { label, minutes, cpuPct, memMax: Math.max(...mems), memP50: pct(mems, 50), memP95: pct(mems, 95), samples: mems.length };
  console.log(`${label}: cpu ${cpuPct.toFixed(3)} % of one core, mem p50 ${(r.memP50 / MB).toFixed(1)} MB, max ${(r.memMax / MB).toFixed(1)} MB`);
  return r;
}
const count = async () => Number((await ctx.s.pool.query('SELECT count(*) FROM telemetry.metrics_host')).rows[0].count);

const started = new Date();
const lines: string[] = [];
let pass = true;
const check = (ok: boolean, msg: string) => {
  pass &&= ok;
  lines.push(`- ${ok ? '✅' : '❌'} ${msg}`);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`);
};
try {
  await sleep(10_000);
  await drain(ctx);
  const [srv] = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers`)).json().data;
  const normal = await phase('normal', NORMAL_MIN);
  const beforeOutage = await count();

  up = false;
  sockets.forEach((x) => x.destroy());
  const outageStart = Date.now();
  const outage = await phase('outage', OUTAGE_MIN);
  const outageEnd = Date.now();
  check((await count()) === beforeOutage, `nothing stored during the ${OUTAGE_MIN} min outage`);
  up = true;

  // Recovery: wait until the outage window is filled (or give up).
  const expected = Math.floor(((outageEnd - outageStart) / 1000) / INTERVAL) - 2;
  const recStart = Date.now();
  let inWindow = 0;
  while (Date.now() - recStart < RECOVER_MAX_MIN * 60_000) {
    await drain(ctx);
    const { rows } = await ctx.s.pool.query('SELECT count(*)::int n FROM telemetry.metrics_host WHERE ts >= $1 AND ts < $2', [new Date(outageStart), new Date(outageEnd)]);
    inWindow = rows[0].n;
    if (inWindow >= expected) break;
    await sleep(10_000);
  }
  const recoverySec = Math.round((Date.now() - recStart) / 1000);
  await sleep(90_000); // a heartbeat (every 60 s) sent after the backlog drained carries the final buffer stats
  await drain(ctx);
  const gap = (await ctx.s.pool.query(`SELECT extract(epoch FROM max(d))::int g FROM (SELECT ts - lag(ts) OVER (ORDER BY ts) d FROM telemetry.metrics_host) x`)).rows[0].g;
  const detail = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers/${srv.id}`)).json().data;

  check(normal.memMax < 30 * MB, `memory < 30 MB during normal operation (max ${(normal.memMax / MB).toFixed(1)} MB, p50 ${(normal.memP50 / MB).toFixed(1)} MB)`);
  check(normal.cpuPct < 1, `CPU < 1 % of one core during normal operation (${normal.cpuPct.toFixed(3)} %)`);
  check(outage.memMax < 30 * MB, `memory < 30 MB while buffering (max ${(outage.memMax / MB).toFixed(1)} MB)`);
  check(inWindow >= expected, `outage window backfilled: ${inWindow} host samples (≥ ${expected}) within ${recoverySec} s of reconnecting`);
  check(gap <= INTERVAL * 2, `no gap in the stored series (largest ${gap} s, interval ${INTERVAL} s)`);
  check((detail.buffer?.dropped ?? 0) === 0 && (detail.buffer?.batches ?? 0) === 0, `buffer drained, nothing dropped (${JSON.stringify(detail.buffer)})`);
  check(detail.containerList.length > 0, `Docker module on: ${detail.containerList.length} containers reported`);

  const host = `${detail.platform} ${detail.platformVersion}, ${detail.cores} cores, kernel ${detail.kernel}`;
  const report = `# Agent benchmark — ${started.toISOString().slice(0, 10)}

Result: **${pass ? 'PASS' : 'FAIL'}**

- Agent: \`moooni-agent:dev\` (distroless image), interval ${INTERVAL} s, heartbeat 60 s, Docker module on (${detail.containerList.length} containers)
- Host: Docker Desktop VM (${host})${process.env.E2E_AGENT_USER ? `; agent run with --user ${process.env.E2E_AGENT_USER} (Docker Desktop socket is root-only)` : ''}
- Server: API + worker in-process, PostgreSQL 16; the agent reaches it through a TCP proxy that is closed for the outage
- Memory: cgroup usage minus page cache, sampled every 15 s. CPU: cgroup CPU time / wall time (% of one core)

| Phase | Duration | CPU (% of one core) | Memory p50 | Memory p95 | Memory max |
|---|---|---|---|---|---|
${[normal, outage].map((r) => `| ${r.label} | ${r.minutes} min | ${r.cpuPct.toFixed(3)} | ${(r.memP50 / MB).toFixed(1)} MB | ${(r.memP95 / MB).toFixed(1)} MB | ${(r.memMax / MB).toFixed(1)} MB |`).join('\n')}

Recovery: ${recoverySec} s after reconnecting the outage window held ${inWindow} host samples; largest gap in the stored series ${gap} s.

${lines.join('\n')}

Reproduce: \`docker build -t moooni-agent:dev agents/infrastructure-go && node tests/performance/run-agent-benchmark.ts\`
`;
  mkdirSync('tests/performance/reports', { recursive: true });
  const file = `tests/performance/reports/agent-${started.toISOString().slice(0, 10)}-${NORMAL_MIN}m-${OUTAGE_MIN}m.md`;
  writeFileSync(file, report);
  console.log(`report: ${file}`);
} finally {
  try {
    execFileSync('docker', ['stop', '-t', '5', name], { stdio: 'ignore' });
  } catch {
    /* already stopped */
  }
  await new Promise((r) => (agent.exitCode !== null ? r(null) : agent.on('exit', r)));
  proxy.close();
  await ctx.close();
}
process.exit(pass ? 0 : 1);
