/**
 * Phase 7 acceptance benchmark against the production compose stack (docker-compose.production.yml):
 * Traefik (TLS) → ingestion replicas → Redis queue → worker replicas → ClickHouse.
 *  - k6 constant arrival rate (RATE req/s × BATCH events) through Traefik over HTTPS
 *  - one worker container is SIGKILLed mid-run and started again 10 s later (at-least-once delivery)
 *  - after the run the queue is drained; distinct stored events are compared with accepted events
 * Writes tests/performance/reports/production-<date>-<eps>eps.md
 *
 * Usage (stack running, admin created):
 *   ENV_FILE=/path/to/.env BENCH_EMAIL=admin@… BENCH_PASSWORD=… BASE_URL=https://moooni.localhost:8443 \
 *   DURATION=30m RATE=100 BATCH=100 node tests/performance/run-production-benchmark.ts
 */
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';

const root = new URL('../../', import.meta.url).pathname;
const env = Object.fromEntries(
  readFileSync(process.env.ENV_FILE ?? '.env', 'utf8')
    .split('\n')
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
) as Record<string, string>;
const BASE = (process.env.BASE_URL ?? 'https://moooni.localhost:8443').replace(/\/+$/, '');
const duration = process.env.DURATION ?? '2m';
const rate = Number(process.env.RATE ?? 100);
const batch = Number(process.env.BATCH ?? 100);
const stack = process.env.COMPOSE_PROJECT ?? 'moooni-prod';
const durationSec = Number(duration.replace(/[a-z]+$/, '')) * (duration.endsWith('m') ? 60 : 1);
const runId = `bench-${Date.now()}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; // local stack: Traefik's default certificate

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const redis = (...args: string[]) => docker('exec', `${stack}-redis-1`, 'redis-cli', '-a', env.REDIS_PASSWORD!, '--no-auth-warning', ...args);
const ch = (sql: string) => docker('exec', `${stack}-clickhouse-1`, 'clickhouse-client', '-u', 'moooni', '--password', env.CLICKHOUSE_PASSWORD!, '-d', 'moooni', '-q', sql);

// 1. tenant: a fresh project and an ingestion key through the API
let cookie = '';
let csrf = '';
async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}/api/v1${path}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const set = res.headers.getSetCookie?.() ?? [];
  if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text}`);
  return (text ? JSON.parse(text) : {}) as T;
}
const login = await api<{ csrfToken: string; organizations: { id: string }[] }>('POST', '/auth/login', { email: process.env.BENCH_EMAIL, password: process.env.BENCH_PASSWORD });
csrf = login.csrfToken;
const orgId = login.organizations[0]!.id;
const project = (await api<{ data: { id: string } }>('POST', `/organizations/${orgId}/projects`, { name: runId })).data.id;
const key = await api<{ token: string }>('POST', `/organizations/${orgId}/api-keys`, { name: runId, type: 'SERVER_INGEST', projectId: project, rateLimitPerSec: 100_000 });

// 2. sampling: queue depth and container resources every 5 s
const queueKey = '{moooni:q:}events';
const deadBefore = Number(redis('llen', '{moooni:q:}dead'));
type Sample = { t: number; queue: number; stats: Record<string, { cpu: number; mem: number }> };
const samples: Sample[] = [];
const parseMem = (s: string) => {
  const m = /([\d.]+)\s*([KMG]i?B|B)/.exec(s);
  if (!m) return 0;
  const unit = { B: 1, KiB: 2 ** 10, MiB: 2 ** 20, GiB: 2 ** 30, KB: 1e3, MB: 1e6, GB: 1e9 }[m[2]!] ?? 1;
  return Number(m[1]) * unit;
};
let sampling = false;
const sampler = setInterval(() => {
  if (sampling) return;
  sampling = true;
  try {
    const stats: Sample['stats'] = {};
    for (const line of docker('stats', '--no-stream', '--format', '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}').split('\n')) {
      const [name, cpu, mem] = line.split('|');
      if (name?.startsWith(`${stack}-`)) stats[name.slice(stack.length + 1)] = { cpu: parseFloat(cpu!), mem: parseMem(mem!.split('/')[0]!) };
    }
    samples.push({ t: Date.now(), queue: Number(redis('get', queueKey) || 0), stats });
  } catch {
    /* a container is restarting */
  } finally {
    sampling = false;
  }
}, 5000);

// 3. kill one worker in the middle of the run
const killAt = Math.round((durationSec * 1000) / 2);
let restartNote = 'not reached';
const killer = setTimeout(async () => {
  const name = `${stack}-worker-1`;
  try {
    console.log(`>>> SIGKILL ${name}`);
    docker('kill', '--signal', 'KILL', name);
    // The restart policy (unless-stopped) brings it back; start it only if it is still down after 10 s.
    await sleep(10_000);
    if (docker('inspect', '-f', '{{.State.Running}}', name) !== 'true') docker('start', name);
    restartNote = `restarted (${docker('inspect', '-f', '{{.State.StartedAt}}', name)})`;
  } catch (err) {
    restartNote = `restart failed: ${(err as Error).message.split('\n')[0]}`;
    console.error(`>>> ${restartNote}`);
  }
}, killAt);

// 4. load
const summaryFile = `${root}tests/performance/reports/k6-summary-${runId}.json`;
const k6 = spawn(
  'k6',
  ['run', '--quiet', '--insecure-skip-tls-verify', '--summary-export', summaryFile, '-e', `BASE_URL=${BASE}`, '-e', `TOKEN=${key.token}`, '-e', `RATE=${rate}`, '-e', `BATCH=${batch}`, '-e', `DURATION=${duration}`, '-e', `RUN_ID=${runId}`, 'tests/performance/ingest.k6.js'],
  { cwd: root, stdio: 'inherit' },
);
await new Promise((r) => k6.on('exit', r));
clearTimeout(killer);

// 5. drain and verify
const drainStart = Date.now();
while (Number(redis('get', queueKey) || 0) > 0 && Date.now() - drainStart < 600_000) await sleep(1000);
const drainMs = Date.now() - drainStart;
await sleep(3000);
clearInterval(sampler);
const summary = JSON.parse(readFileSync(summaryFile, 'utf8'));
const m = summary.metrics;
const accepted = m.events_accepted?.count ?? 0;
const where = `project_id = '${project}'`;
const [distinct, rows] = ch(`SELECT uniqExact(event_id), count() FROM logs WHERE ${where}`).split('\t').map(Number) as [number, number];
const dead = Number(redis('llen', '{moooni:q:}dead')) - deadBefore;
const chSize = ch(`SELECT formatReadableSize(sum(bytes_on_disk)) FROM system.parts WHERE active AND database = 'moooni' AND table = 'logs'`);

const d = m['http_req_duration{expected_response:true}'] ?? m.http_req_duration;
const names = [...new Set(samples.flatMap((s) => Object.keys(s.stats)))].sort();
const statRow = (n: string) => {
  const xs = samples.map((s) => s.stats[n]).filter((x): x is { cpu: number; mem: number } => !!x);
  const avg = xs.reduce((a, x) => a + x.cpu, 0) / Math.max(1, xs.length);
  return `| ${n} | ${avg.toFixed(0)} % | ${Math.max(0, ...xs.map((x) => x.cpu)).toFixed(0)} % | ${(Math.max(0, ...xs.map((x) => x.mem)) / 2 ** 20).toFixed(0)} MB |`;
};
const maxQueue = Math.max(0, ...samples.map((s) => s.queue));
const t0 = samples[0]?.t ?? Date.now();
const per5 = new Map<number, number>();
for (const s of samples) {
  const k = Math.floor((s.t - t0) / 300_000) * 5;
  per5.set(k, Math.max(per5.get(k) ?? 0, s.queue));
}
const backlog = [...per5].map(([k, v]) => `| ${k}–${k + 5} | ${v} |`).join('\n');
const failed = (1 - (m.checks?.value ?? 1)) * 100;
const pass = d['p(95)'] < 100 && distinct >= accepted && (m.requests_throttled?.count ?? 0) === 0 && failed === 0 && dead === 0;
let dockerInfo = '';
try {
  dockerInfo = docker('info', '--format', '{{.NCPU}} CPUs · {{.MemTotal}} B · {{.OperatingSystem}}').replace(/(\d+) B/, (_, b) => `${(Number(b) / 2 ** 30).toFixed(1)} GB`);
} catch {
  /* ignore */
}

const report = `# Production-profile ingestion benchmark — ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC

**Result: ${pass ? 'PASS' : 'FAIL'}** (target: ${rate * batch} events/s sustained for ${duration}, P95 ack < 100 ms, zero loss across a worker crash)

## Setup
| | |
|---|---|
| Host | ${os.cpus()[0]?.model} · ${os.cpus().length} cores · ${(os.totalmem() / 2 ** 30).toFixed(0)} GB RAM · ${os.platform()} ${os.release()} |
| Docker | ${dockerInfo} (every container of the stack shares this VM) |
| Stack | \`docker-compose.production.yml\`: Traefik v3.2 (TLS) → ${names.filter((n) => n.startsWith('ingestion')).length} × ingestion → Redis 7.4 (AOF everysec) → ${names.filter((n) => n.startsWith('worker')).length} × worker → ClickHouse 24.8; PostgreSQL 17 for metadata |
| Load | k6 (on the host, outside Docker) constant arrival: ${rate} req/s × ${batch} events = **${rate * batch} events/s** for ${duration}, HTTPS through Traefik |
| Event | LOG, ~400 B JSON, mixed severities/services, unique event_id |
| Durability | 202 after the batch is in Redis (AOF, fsync every second) |
| Fault injection | \`worker-1\` SIGKILLed at ${killAt / 1000} s; ${restartNote} |

## Results
| Metric | Value |
|---|---|
| Requests | ${m.http_reqs.count} (${m.http_reqs.rate.toFixed(1)}/s) |
| Events accepted (202) | ${accepted} |
| Distinct events stored (ClickHouse) | ${distinct} (${rows} rows before background merges) |
| Lost events | **${Math.max(0, accepted - distinct)}** |
| Stored without a 202 (client timed out after the event was queued) | ${Math.max(0, distinct - accepted)} |
| Dead-lettered jobs during the run | ${dead} |
| Throttled (429) / failed checks | ${m.requests_throttled?.count ?? 0} / ${failed.toFixed(3)} % |
| Ack latency avg / p50 / p90 | ${d.avg.toFixed(1)} / ${d.med.toFixed(1)} / ${d['p(90)'].toFixed(1)} ms |
| **Ack latency p95 / p99 / max** | **${d['p(95)'].toFixed(1)}** / ${d['p(99)'].toFixed(1)} / ${d.max.toFixed(1)} ms |
| Max queue backlog (events) | ${maxQueue} |
| Drain time after load | ${(drainMs / 1000).toFixed(1)} s |
| ClickHouse \`logs\` size on disk | ${chSize} |

### Queue backlog over time (max per 5 min)
| Minute | Backlog (events) |
|---|---|
${backlog}

### Containers (docker stats every 5 s; 100 % = one core)
| Container | CPU avg | CPU max | Memory max |
|---|---|---|---|
${names.map(statRow).join('\n')}

## Notes
- Client, proxy, application and databases share one machine; k6 competes with the stack for CPU.
- The killed worker's leased jobs become visible again after the visibility timeout and are processed by the other
  worker (at-least-once); duplicates are removed by event id (ADR 0019), so distinct stored events must equal accepted.
- Reproduce: \`ENV_FILE=… BENCH_EMAIL=… BENCH_PASSWORD=… DURATION=${duration} RATE=${rate} BATCH=${batch} node tests/performance/run-production-benchmark.ts\`
`;
const file = `${root}tests/performance/reports/production-${new Date().toISOString().slice(0, 10)}-${rate * batch}eps-${duration}.md`;
writeFileSync(file, report);
console.log(report);
process.exit(pass ? 0 : 1);
