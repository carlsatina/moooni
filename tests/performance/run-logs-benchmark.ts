/**
 * Log search benchmark (Phase 3 acceptance: first page of a log search over 50 M rows < 500 ms, PG profile).
 *  - fresh database; LOGS rows (default 50 M) spread over the last 14 days up to now, generated in SQL
 *    (12 services, 40 hosts, 30 message templates, ~40 % with trace ids, severity mostly INFO)
 *  - every request the Logs explorer makes is timed through the real HTTP stack (Fastify inject)
 * Writes tests/performance/reports/logs-<date>-<n>M.md
 *
 * Usage: BENCH_DATABASE_URL=postgresql://localhost:5432/moooni_bench_logs LOGS=50000000 node tests/performance/run-logs-benchmark.ts
 * Disk: ~0.5 KB per row including indexes (measure with a smaller LOGS first).
 */
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import pg from 'pg';
import { createLogger, loadConfig } from '@moooni/shared';
import { createPrisma } from '@moooni/database';
import { LocalRateLimiter, PgQueue } from '@moooni/queue';
import { FsArtifactStore, PgAnalyticsStore, PgIssueStore, PgLogStore, PgPlatformMetricsStore, PgUsageStore, PgMetricStore, PgUptimeStore, PgTraceStore, createPgPool } from '@moooni/telemetry-storage';
import { buildApp } from '@moooni/api';
import { runAllMigrations } from '../../apps/worker/src/migrate.ts';

const url = process.env.BENCH_DATABASE_URL ?? 'postgresql://localhost:5432/moooni_bench_logs';
const total = Number(process.env.LOGS ?? 50_000_000);
const iterations = Number(process.env.ITERATIONS ?? 20);
const DAYS = 14;
const DAY = 86_400_000;
const CHUNKS_PER_DAY = 4;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

// 1. fresh database
const db = new URL(url).pathname.slice(1);
const admin = new pg.Client({ connectionString: Object.assign(new URL(url), { pathname: '/postgres' }).toString() });
await admin.connect();
await admin.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
await admin.query(`CREATE DATABASE "${db}"`);
await admin.end();
await runAllMigrations(url);

const config = loadConfig({ DATABASE_URL: url, NODE_ENV: 'production', MOOONI_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'), LOG_LEVEL: 'warn', COOKIE_SECURE: 'false' });
const pool = createPgPool(url, 10);
const setupPool = new pg.Pool({ connectionString: url, max: 2 }); // generation/ANALYZE: no statement timeout
const prisma = createPrisma({ url });
const app = await buildApp(
  { config, prisma, pool, logger: createLogger('bench', 'warn'), logs: new PgLogStore(pool), analytics: new PgAnalyticsStore(pool), issues: new PgIssueStore(pool), artifacts: new FsArtifactStore(config.artifacts.dir), platformMetrics: new PgPlatformMetricsStore(pool), usage: new PgUsageStore(pool),
    infraMetrics: new PgMetricStore(pool),
    uptime: new PgUptimeStore(pool), traces: new PgTraceStore(pool), queue: new PgQueue(pool, { maxPendingEvents: 1000 }), limiter: new LocalRateLimiter() },
  { docs: false },
);
await app.ready();

// 2. admin + project through the API
const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Bench', email: 'bench@example.com', password: 'benchmark passphrase 123', organizationName: 'Bench' } });
const me = setup.json();
const cookie = setup.headers['set-cookie'] as string | string[];
const headers = { cookie: (Array.isArray(cookie) ? cookie : [cookie]).map((c) => c.split(';')[0]).join('; '), 'x-csrf-token': me.csrfToken };
const orgId = me.organizations[0].id;
const project = (await app.inject({ method: 'POST', url: `/api/v1/organizations/${orgId}/projects`, headers, payload: { name: 'Backend' } })).json().data;

// 3. data: partitions for every UTC day touched, then rows in chunks ending now
const now = Date.now();
const firstDay = Math.floor((now - DAYS * DAY) / DAY) * DAY;
for (let t = firstDay; t <= now + DAY; t += DAY) {
  const s = new Date(t);
  await setupPool.query(
    `CREATE TABLE IF NOT EXISTS telemetry.logs_${s.toISOString().slice(0, 10).replaceAll('-', '')} PARTITION OF telemetry.logs FOR VALUES FROM ('${s.toISOString()}') TO ('${new Date(t + DAY).toISOString()}')`,
  );
}
const chunks = DAYS * CHUNKS_PER_DAY;
const perChunk = Math.ceil(total / chunks);
const span = DAY / CHUNKS_PER_DAY / 1000;
const genStart = performance.now();
for (let c = chunks - 1; c >= 0; c--) {
  const start = new Date(now - (c + 1) * (DAY / CHUNKS_PER_DAY));
  await setupPool.query(
    `INSERT INTO telemetry.logs (organization_id, project_id, application_id, event_id, ts, received_at, severity, service, environment,
       release, host_id, container_id, session_id, request_id, trace_id, span_id, message, attributes)
     SELECT $1, $2, NULL, gen_random_uuid(), ts, ts, sev,
       (ARRAY['api','checkout','payments','catalog','search','auth','cart','orders','shipping','notifications','billing','worker'])[1 + h % 12],
       'production', '4.2.' || (h % 3), 'host-' || (h % 40), NULL, NULL,
       CASE WHEN h % 5 < 2 THEN 'req-${c}-' || s END,
       CASE WHEN h % 5 < 2 THEN md5('t-${c}-' || (s / 4)) END,
       CASE WHEN h % 5 < 2 THEN substr(md5('s-${c}-' || s), 1, 16) END,
       (ARRAY['GET /api/orders completed','POST /api/checkout completed','payment declined by issuer','user signed in','cache miss for product',
              'slow query on orders table','retrying upstream request','connection pool exhausted','request validation failed','job processed',
              'webhook delivered','inventory reserved','email queued','token refreshed','search index updated','shipment created',
              'cart updated','price recalculated','session expired','rate limit applied','feature flag evaluated','report generated',
              'file uploaded','invoice issued','refund processed','circuit breaker opened','health check ok','config reloaded',
              'message consumed','background sync finished'])[1 + h % 30]
         || ' id=' || (h % 100000) || CASE WHEN s % 100000 = 7 THEN ' kangaroo' ELSE '' END,
       jsonb_build_object('route', '/api/' || (ARRAY['orders','checkout','products','users','search'])[1 + h % 5], 'status', (ARRAY[200,200,200,201,404,500])[1 + h % 6])
     FROM (SELECT s, abs(hashtext(s::text || '-${c}')) AS h,
                  $3::timestamptz + (s::float8 * $4 / $5) * interval '1 second' AS ts
           FROM generate_series(0, $5::int - 1) s) g,
          LATERAL (SELECT CASE WHEN h % 100 < 2 THEN 5 WHEN h % 100 < 8 THEN 4 WHEN h % 100 < 20 THEN 2 ELSE 3 END AS sev) v`,
    [orgId, project.id, start, span, perChunk],
  );
  if (c % CHUNKS_PER_DAY === 0) log(`generated day -${c / CHUNKS_PER_DAY}`);
}
const genSec = (performance.now() - genStart) / 1000;
// The worker maintains log_volume on every insert; bulk SQL generation bypasses it, so build it like the 0004 backfill.
const volStart = performance.now();
await setupPool.query(
  `INSERT INTO telemetry.log_volume
   SELECT organization_id, project_id, to_timestamp(floor(extract(epoch FROM ts) / 300) * 300), coalesce(service, ''),
          coalesce(environment, ''), severity, count(*)
   FROM telemetry.logs GROUP BY 1, 2, 3, 4, 5, 6`,
);
log(`log_volume built in ${((performance.now() - volStart) / 1000).toFixed(0)} s`);
await setupPool.query('ANALYZE telemetry.logs');
await setupPool.query('ANALYZE telemetry.log_volume');
const { rows: [{ n: rawCount }] } = await pool.query(`SELECT count(*)::bigint n FROM telemetry.logs`);
const { rows: [{ size, bytes }] } = await pool.query(`SELECT pg_size_pretty(pg_database_size(current_database())) size, pg_database_size(current_database())::bigint bytes`);
log(`generated ${rawCount} logs in ${genSec.toFixed(0)} s; database ${size}`);

// Known ids for lookups (one trace/request from 3 days ago).
const { rows: [probe] } = await pool.query(
  `SELECT trace_id, request_id FROM telemetry.logs WHERE ts > now() - interval '3 days' AND ts < now() - interval '3 days' + interval '1 minute' AND trace_id IS NOT NULL LIMIT 1`,
);

// 4. timings
const iso = (t: number) => new Date(t).toISOString();
type Row = { name: string; p50: number; p95: number; max: number };
const results: Row[] = [];
async function time(name: string, urlPath: string): Promise<unknown> {
  const ms: number[] = [];
  let body: unknown;
  for (let i = 0; i < iterations; i++) {
    const t = performance.now();
    const r = await app.inject({ method: 'GET', url: urlPath, headers });
    ms.push(performance.now() - t);
    if (r.statusCode !== 200) throw new Error(`${name}: ${r.statusCode} ${r.body}`);
    body = r.json();
  }
  ms.sort((a, b) => a - b);
  const row = { name, p50: ms[Math.floor(ms.length * 0.5)]!, p95: ms[Math.ceil(ms.length * 0.95) - 1]!, max: ms[ms.length - 1]! };
  results.push(row);
  log(`${name.padEnd(52)} p50 ${row.p50.toFixed(0)} ms  p95 ${row.p95.toFixed(0)} ms`);
  return body;
}
const base = `/api/v1/projects/${project.id}/logs`;
const range = (ms: number) => `from=${iso(now - ms)}&to=${iso(now)}`;
const H = 3_600_000;
const p24 = (await time('[24 h] first page (100)', `${base}?${range(24 * H)}&limit=100`)) as { nextCursor: string };
await time('[1 h] first page (default view)', `${base}?${range(H)}&limit=100`);
await time('[7 d] first page', `${base}?${range(7 * DAY)}&limit=100`);
await time('[14 d] first page', `${base}?${range(14 * DAY)}&limit=100`);
await time('[24 h] next page (cursor)', `${base}?${range(24 * H)}&limit=100&cursor=${encodeURIComponent(p24.nextCursor)}`);
await time('[24 h] severity ≥ ERROR', `${base}?${range(24 * H)}&limit=100&minSeverity=ERROR`);
await time('[7 d] severity ≥ ERROR', `${base}?${range(7 * DAY)}&limit=100&minSeverity=ERROR`);
await time('[24 h] service = payments', `${base}?${range(24 * H)}&limit=100&service=payments`);
await time('[24 h] full text "declined" (1 in 30 rows)', `${base}?${range(24 * H)}&limit=100&q=declined`);
await time('[7 d] full text "kangaroo" (1 in 100 000 rows)', `${base}?${range(7 * DAY)}&limit=100&q=kangaroo`);
await time('[14 d] full text "kangaroo"', `${base}?${range(14 * DAY)}&limit=100&q=kangaroo`);
await time('[14 d] trace id lookup', `${base}?${range(14 * DAY)}&limit=100&traceId=${probe.trace_id}`);
await time('[14 d] request id lookup', `${base}?${range(14 * DAY)}&limit=100&requestId=${probe.request_id}`);
const search = results.slice();
await time('[24 h] histogram', `${base}/histogram?${range(24 * H)}`);
await time('[7 d] histogram', `${base}/histogram?${range(7 * DAY)}`);
await time('[24 h] services list', `${base}/services?${range(24 * H)}`);
await time('[24 h] attribute filter route:/api/orders (no index)', `${base}?${range(24 * H)}&limit=100&attr=route:/api/orders`);
await time('[24 h] attribute filter status:500 + severity ≥ ERROR', `${base}?${range(24 * H)}&limit=100&attr=status:500&minSeverity=ERROR`);
const extra = results.slice(search.length);

const worst = Math.max(...search.map((r) => r.p95));
const pass = worst < 500;
const table = (rows: Row[]) => rows.map((r) => `| ${r.name} | ${r.p50.toFixed(0)} | ${r.p95.toFixed(0)} | ${r.max.toFixed(0)} |`).join('\n');
const date = new Date().toISOString().slice(0, 10);
const file = `tests/performance/reports/logs-${date}-${Math.round(Number(rawCount) / 1e6)}M.md`;
writeFileSync(
  new URL(`../../${file}`, import.meta.url),
  `# Log search benchmark — ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC

**Result: ${pass ? 'PASS' : 'FAIL'}** (target: first page < 500 ms P95 for log searches, ${Number(rawCount).toLocaleString('en')} log rows, PG profile)

## Setup
| | |
|---|---|
| Host | ${os.cpus()[0]?.model} · ${os.cpus().length} cores · ${Math.round(os.totalmem() / 2 ** 30)} GB RAM · ${os.platform()} ${os.release()} |
| Node | ${process.version} |
| Database | PostgreSQL (local, same host, default settings), ${size} after load (${(Number(bytes) / Number(rawCount)).toFixed(0)} bytes/row incl. indexes) |
| Data | ${Number(rawCount).toLocaleString('en')} logs over the last ${DAYS} days (~${Math.round(Number(rawCount) / DAYS).toLocaleString('en')}/day), 12 services, 40 hosts, 40 % with trace ids |
| Generation | ${genSec.toFixed(0)} s (SQL, indexes maintained during insert) |
| Method | Each request ${iterations}× sequentially through Fastify (\`inject\`: auth, validation, serialization; no network) |

## Log searches (first page, 100 rows)
| Request | p50 ms | p95 ms | max ms |
|---|---|---|---|
${table(search)}

**Worst p95: ${worst.toFixed(0)} ms.**

## Other requests (informational)
| Request | p50 ms | p95 ms | max ms |
|---|---|---|---|
${table(extra)}

## Notes
- Attribute filters (\`attr=key:value\`) are not indexed (JSONB \`->>\` on the scanned range); combine them with selective filters.
- Reproduce: \`BENCH_DATABASE_URL=postgresql://localhost:5432/moooni_bench_logs LOGS=${total} node tests/performance/run-logs-benchmark.ts\`
`,
);
log(`report: ${file} — ${pass ? 'PASS' : 'FAIL'}`);
await app.close();
await pool.end();
await setupPool.end();
await prisma.$disconnect();
