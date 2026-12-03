/**
 * Reproducible ingestion benchmark (Phase 1 acceptance):
 *  - fresh database, api+ingestion process and a SEPARATE worker process
 *  - k6 constant arrival rate (RATE req/s × BATCH events)
 *  - the worker is killed (SIGKILL) and restarted mid-run to prove at-least-once delivery
 *  - after the run the queue is drained and stored rows are compared with accepted events
 * Writes tests/performance/reports/ingest-<date>.md
 *
 * Usage: BENCH_DATABASE_URL=postgresql://localhost:5432/moooni_bench DURATION=10m node tests/performance/run-ingest-benchmark.ts
 */
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import pg from 'pg';
import { randomToken, sha256Hex } from '@moooni/shared';
import { runAllMigrations } from '../../apps/worker/src/migrate.ts';

const url = process.env.BENCH_DATABASE_URL ?? 'postgresql://localhost:5432/moooni_bench';
const duration = process.env.DURATION ?? '2m';
const rate = Number(process.env.RATE ?? 20);
const batch = Number(process.env.BATCH ?? 50);
const port = 3990;
const runId = `bench-${Date.now()}`;
const root = new URL('../../', import.meta.url).pathname;
const durationSec = Number(duration.replace(/[a-z]+$/, '')) * (duration.endsWith('m') ? 60 : 1);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 1. fresh database
const db = new URL(url).pathname.slice(1);
const admin = new pg.Client({ connectionString: Object.assign(new URL(url), { pathname: '/postgres' }).toString() });
await admin.connect();
await admin.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
await admin.query(`CREATE DATABASE "${db}"`);
await admin.end();
await runAllMigrations(url);
const pool = new pg.Pool({ connectionString: url, max: 2 });

// 2. tenant + ingestion key
const token = `mk_srv_${randomToken(40)}`;
const { rows: [org] } = await pool.query(`INSERT INTO organizations (id, name, slug, updated_at) VALUES (gen_random_uuid(), 'Bench', 'bench', now()) RETURNING id`);
const { rows: [project] } = await pool.query(`INSERT INTO projects (id, organization_id, name, slug, updated_at) VALUES (gen_random_uuid(), $1, 'bench', 'bench', now()) RETURNING id`, [org.id]);
await pool.query(
  `INSERT INTO api_keys (id, organization_id, project_id, type, name, prefix, secret_hash, rate_limit_per_sec) VALUES (gen_random_uuid(), $1, $2, 'SERVER_INGEST', 'bench', $3, $4, 100000)`,
  [org.id, project.id, token.slice(0, 13), sha256Hex(token)],
);

// 3. processes
const env = { ...process.env, NODE_ENV: 'production', MOOONI_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'), DATABASE_URL: url, PORT: String(port), LOG_LEVEL: 'warn', COOKIE_SECURE: 'false' };
const start = (roles: string): ChildProcess =>
  spawn('node', ['apps/api/src/main.ts'], { cwd: root, env: { ...env, MOOONI_ROLES: roles }, stdio: ['ignore', 'inherit', 'inherit'] });
const api = start('api,ingestion');
let worker = start('worker');
for (let i = 0; i < 60; i++) {
  if (await fetch(`http://localhost:${port}/ready`).then((r) => r.ok).catch(() => false)) break;
  await sleep(500);
}

// sample process resource usage every 5s
const samples: { t: number; apiRss: number; workerRss: number; apiCpu: number; workerCpu: number; queue: number }[] = [];
const ps = (pid?: number) => {
  if (!pid) return { rss: 0, cpu: 0 };
  try {
    const out = execSync(`ps -o rss=,%cpu= -p ${pid}`).toString().trim().split(/\s+/);
    return { rss: Number(out[0]) * 1024, cpu: Number(out[1]) };
  } catch {
    return { rss: 0, cpu: 0 };
  }
};
const sampler = setInterval(async () => {
  const a = ps(api.pid);
  const w = ps(worker.pid);
  const { rows } = await pool.query('SELECT coalesce(sum(event_count),0)::int AS n FROM ingest.queue');
  samples.push({ t: Date.now(), apiRss: a.rss, workerRss: w.rss, apiCpu: a.cpu, workerCpu: w.cpu, queue: rows[0].n });
}, 5000);

// 4. kill and restart the worker in the middle of the run
const restartAt = Math.round((durationSec * 1000) / 2);
const killer = setTimeout(async () => {
  console.log('>>> SIGKILL worker');
  worker.kill('SIGKILL');
  await sleep(10_000);
  console.log('>>> restarting worker');
  worker = start('worker');
}, restartAt);

// 5. k6
const summaryFile = `${root}tests/performance/reports/k6-summary-${runId}.json`;
const k6 = spawn(
  'k6',
  ['run', '--quiet', '--summary-export', summaryFile, '-e', `BASE_URL=http://localhost:${port}`, '-e', `TOKEN=${token}`, '-e', `RATE=${rate}`, '-e', `BATCH=${batch}`, '-e', `DURATION=${duration}`, '-e', `RUN_ID=${runId}`, 'tests/performance/ingest.k6.js'],
  { cwd: root, stdio: 'inherit' },
);
await new Promise((r) => k6.on('exit', r));
clearTimeout(killer);

// 6. drain and verify
const drainStart = Date.now();
for (;;) {
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM ingest.queue');
  if (rows[0].n === 0 || Date.now() - drainStart > 300_000) break;
  await sleep(1000);
}
const drainMs = Date.now() - drainStart;
clearInterval(sampler);
const summary = JSON.parse(readFileSync(summaryFile, 'utf8'));
const m = summary.metrics;
const acceptedEvents = m.events_accepted?.count ?? 0;
const { rows: [stored] } = await pool.query(`SELECT count(*)::int AS n FROM telemetry.logs WHERE attributes->>'run' = $1`, [runId]);
const { rows: [dead] } = await pool.query('SELECT count(*)::int AS n FROM ingest.dead_letter');
const { rows: [size] } = await pool.query(`SELECT pg_size_pretty(pg_database_size(current_database())) AS s`);
api.kill('SIGTERM');
worker.kill('SIGTERM');
await pool.end();

const d = m['http_req_duration{expected_response:true}'] ?? m.http_req_duration;
const max = (k: keyof (typeof samples)[number]) => Math.max(0, ...samples.map((s) => s[k] as number));
const avg = (k: keyof (typeof samples)[number]) => (samples.length ? samples.reduce((a, s) => a + (s[k] as number), 0) / samples.length : 0);
const mb = (b: number) => `${(b / 1048576).toFixed(0)} MB`;
const pass = d['p(95)'] < 100 && stored.n === acceptedEvents && (m.requests_throttled?.count ?? 0) === 0;

const report = `# Ingestion benchmark — ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC

**Result: ${pass ? 'PASS' : 'FAIL'}** (target: sustained ${rate * batch} events/s, P95 ack < 100 ms, zero loss across a worker crash)

## Setup
| | |
|---|---|
| Host | ${os.cpus()[0]?.model} · ${os.cpus().length} cores · ${(os.totalmem() / 2 ** 30).toFixed(0)} GB RAM · ${os.platform()} ${os.release()} |
| Node | ${process.version} |
| Database | PostgreSQL (local, same host), lightweight profile (PG queue + PG storage) |
| Topology | 1 × api+ingestion process, 1 × worker process (concurrency 2, 20 batches/lease) |
| Load | k6 constant arrival: ${rate} req/s × ${batch} events = **${rate * batch} events/s** for ${duration} |
| Event | LOG, ~400 B JSON, 7 attributes, mixed severities/services, unique event_id |
| Durability | synchronous_commit on (PostgreSQL default); 202 returned after the batch is committed to \`ingest.queue\` |
| Fault injection | worker SIGKILLed at ${restartAt / 1000}s and restarted 10s later |

## Results
| Metric | Value |
|---|---|
| Requests | ${m.http_reqs.count} (${m.http_reqs.rate.toFixed(1)}/s) |
| Events accepted (202) | ${acceptedEvents} |
| Events stored after drain | ${stored.n} |
| Lost events | **${acceptedEvents - stored.n}** |
| Dead-lettered batches | ${dead.n} |
| Throttled requests (429) | ${m.requests_throttled?.count ?? 0} |
| Failed checks | ${((1 - (m.checks?.value ?? 1)) * 100).toFixed(3)} % |
| Ack latency avg / p50 / p90 | ${d.avg.toFixed(1)} / ${d.med.toFixed(1)} / ${d['p(90)'].toFixed(1)} ms |
| **Ack latency p95 / p99 / max** | **${d['p(95)'].toFixed(1)}** / ${d['p(99)'].toFixed(1)} / ${d.max.toFixed(1)} ms |
| Max queue depth (events) | ${max('queue')} |
| Drain time after load | ${(drainMs / 1000).toFixed(1)} s |
| api+ingestion RSS max / CPU avg | ${mb(max('apiRss'))} / ${avg('apiCpu').toFixed(0)} % of one core |
| worker RSS max / CPU avg | ${mb(max('workerRss'))} / ${avg('workerCpu').toFixed(0)} % of one core |
| Database size after run | ${size.s} |

## Notes
- Client and server share one machine, so k6 competes for CPU with the platform; dedicated hardware will do better.
- Queue depth spikes while the worker is down and drains after restart; ingestion keeps acknowledging because the queue is durable.
- Reproduce: \`BENCH_DATABASE_URL=postgresql://localhost:5432/moooni_bench DURATION=${duration} RATE=${rate} BATCH=${batch} node tests/performance/run-ingest-benchmark.ts\`
`;
const file = `${root}tests/performance/reports/ingest-${new Date().toISOString().slice(0, 10)}-${rate * batch}eps.md`;
writeFileSync(file, report);
console.log(report);
process.exit(pass ? 0 : 1);
