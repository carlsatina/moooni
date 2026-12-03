/**
 * End-to-end check of the Go agent against a real API + worker (test database), including an outage.
 *   docker build -t moooni-agent:dev agents/infrastructure-go
 *   TEST_DATABASE_URL=… node tests/manual/agent-e2e.ts [outageSeconds=20]
 * The agent container reaches the API through a local TCP proxy that is switched off for the outage; afterwards the
 * agent must backfill the buffered samples so the series has no gap. Truncates the test database.
 * Docker Desktop (macOS) exposes the socket as root:root 0755, so a non-root agent cannot read it there: set
 * E2E_AGENT_USER=0 for this check. On Linux the socket is root:docker 0660 and `--group-add <gid>` suffices.
 */
import { spawn, execFileSync } from 'node:child_process';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { call, createCtx, createKey, createProject, drain, setupAdmin } from '../integration/helpers.ts';

const outage = Number(process.argv[2] ?? 20);
const INTERVAL = 5;
const ctx = await createCtx();
await ctx.reset();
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
const name = `moooni-agent-e2e-${process.pid}`;
const agent = spawn('docker', [
  'run', '--rm', '--name', name, '-e', `MOOONI_URL=http://host.docker.internal:${proxyPort}`, '-e', `MOOONI_API_KEY=${token}`,
  '-e', `MOOONI_INTERVAL=${INTERVAL}s`, '-e', 'MOOONI_HEARTBEAT_INTERVAL=10s', '-e', 'MOOONI_HOST_ID=e2e-host',
  '-v', '/var/run/docker.sock:/var/run/docker.sock:ro', '--group-add', '0',
  ...(process.env.E2E_AGENT_USER ? ['--user', process.env.E2E_AGENT_USER] : []),
  'moooni-agent:dev',
], { stdio: ['ignore', 'inherit', 'inherit'] });

const pump = async (seconds: number) => {
  for (let i = 0; i < seconds; i++) {
    await drain(ctx);
    await sleep(1000);
  }
  await drain(ctx);
};
const count = async () => Number((await ctx.s.pool.query('SELECT count(*) FROM telemetry.metrics_host')).rows[0].count);

let ok = true;
const check = (cond: boolean, msg: string) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`);
  ok &&= cond;
};
try {
  await pump(17);
  const before = await count();
  const [srv] = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers`)).json().data;
  check(!!srv && srv.status === 'online', `server registered and online (${srv?.hostname}, ${srv?.platform} ${srv?.platformVersion}, ${srv?.cores} cores)`);
  check(srv?.latest?.cpuPct !== null && srv?.latest?.memPct > 0, `latest host metrics (cpu ${srv?.latest?.cpuPct} %, mem ${srv?.latest?.memPct} %)`);
  check(srv?.containers?.total > 0, `containers reported (${srv?.containers?.running}/${srv?.containers?.total} running)`);
  check(before >= 2, `host samples before outage: ${before}`);

  console.log(`-- outage: ${outage}s`);
  up = false;
  sockets.forEach((x) => x.destroy());
  const t0 = Date.now();
  await pump(outage);
  const during = await count();
  check(during === before, `nothing arrives during the outage (${during})`);
  up = true;
  // The agent is in backoff; give it time to retry (max backoff grows with outage length).
  await pump(Math.min(60, outage + 15));
  const after = await count();
  const expectedMin = before + Math.floor(outage / INTERVAL) - 1;
  check(after >= expectedMin, `backfilled after outage: ${after} samples (≥ ${expectedMin})`);
  const { rows } = await ctx.s.pool.query(
    `SELECT max(gap) AS gap FROM (SELECT ts - lag(ts) OVER (ORDER BY ts) AS gap FROM telemetry.metrics_host) g`,
  );
  const gapSec = rows[0].gap ? (rows[0].gap.minutes ?? 0) * 60 + (rows[0].gap.seconds ?? 0) : 0;
  check(gapSec <= INTERVAL * 2, `no gap in the series (largest gap ${gapSec}s, outage started ${Math.round((Date.now() - t0) / 1000)}s ago)`);
  const detail = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/servers/${srv.id}`)).json().data;
  check(detail.disks.length > 0 && detail.network.length >= 0, `server detail: ${detail.disks.length} disks, ${detail.network.length} interfaces`);
} finally {
  execFileSync('docker', ['stop', '-t', '5', name], { stdio: 'ignore' });
  await new Promise((r) => agent.on('exit', r));
  proxy.close();
  await ctx.close();
}
process.exit(ok ? 0 : 1);
