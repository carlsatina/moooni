/**
 * Analytics dashboard benchmark (Phase 2 acceptance: dashboard P95 < 300 ms on 10 M page views, PG profile).
 *  - fresh database; PAGEVIEWS page views (default 10 M) spread over 90 days are generated in SQL
 *    (~3 views per session, ~1.3 sessions per daily visitor, 200 pages, 40 referrers, 12 countries…)
 *  - daily rollups are computed for every past day, exactly as the worker does
 *  - every request the dashboard makes is timed through the real HTTP stack (Fastify inject, auth, validation, serialization)
 * Writes tests/performance/reports/analytics-<date>-<n>pv.md
 *
 * Usage: BENCH_DATABASE_URL=postgresql://localhost:5432/moooni_bench_analytics PAGEVIEWS=10000000 node tests/performance/run-analytics-benchmark.ts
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

const url = process.env.BENCH_DATABASE_URL ?? 'postgresql://localhost:5432/moooni_bench_analytics';
const total = Number(process.env.PAGEVIEWS ?? 10_000_000);
const iterations = Number(process.env.ITERATIONS ?? 20);
/** REUSE=1: measure against the dataset a previous run left in the database (same UTC day), skipping generation and rollups. */
const reuse = process.env.REUSE === '1';
const DAYS = 90;
const DAY = 86_400_000;
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

// 1. fresh database
if (!reuse) {
  const db = new URL(url).pathname.slice(1);
  const admin = new pg.Client({ connectionString: Object.assign(new URL(url), { pathname: '/postgres' }).toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${db}"`);
  await admin.end();
}
await runAllMigrations(url);

const config = loadConfig({ DATABASE_URL: url, NODE_ENV: 'production', MOOONI_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'), LOG_LEVEL: 'warn', COOKIE_SECURE: 'false' });
const pool = createPgPool(url, 10);
// Bulk generation and ANALYZE are setup, not measured: no statement timeout.
const setupPool = new pg.Pool({ connectionString: url, max: 2 });
const prisma = createPrisma({ url });
const analytics = new PgAnalyticsStore(pool);
const app = await buildApp(
  { config, prisma, pool, logger: createLogger('bench', 'warn'), logs: new PgLogStore(pool), analytics, issues: new PgIssueStore(pool), artifacts: new FsArtifactStore(config.artifacts.dir), platformMetrics: new PgPlatformMetricsStore(pool), usage: new PgUsageStore(pool),
    infraMetrics: new PgMetricStore(pool),
    uptime: new PgUptimeStore(pool), traces: new PgTraceStore(pool), queue: new PgQueue(pool, { maxPendingEvents: 1000 }), limiter: new LocalRateLimiter() },
  { docs: false },
);
await app.ready();

// 2. admin + project through the API
const setup = reuse
  ? await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'bench@example.com', password: 'benchmark passphrase 123' } })
  : await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Bench', email: 'bench@example.com', password: 'benchmark passphrase 123', organizationName: 'Bench' } });
const me = setup.json();
const cookie = setup.headers['set-cookie'] as string | string[];
const headers = { cookie: (Array.isArray(cookie) ? cookie : [cookie]).map((c) => c.split(';')[0]).join('; '), 'x-csrf-token': me.csrfToken };
const orgId = me.organizations[0].id;
const project = reuse
  ? (await app.inject({ method: 'GET', url: `/api/v1/organizations/${orgId}/projects`, headers })).json().data[0]
  : (await app.inject({ method: 'POST', url: `/api/v1/organizations/${orgId}/projects`, headers, payload: { name: 'Site' } })).json().data;

// 3. data
const today = Math.floor(Date.now() / DAY) * DAY;
let genSec = NaN;
let rollSec = NaN;
if (!reuse) {
  log(`creating ${DAYS + 1} daily partitions`);
  for (let d = -DAYS; d <= 1; d++) {
    const s = new Date(today + d * DAY);
    const name = s.toISOString().slice(0, 10).replaceAll('-', '');
    await setupPool.query(`CREATE TABLE IF NOT EXISTS telemetry.analytics_events_${name} PARTITION OF telemetry.analytics_events FOR VALUES FROM ('${s.toISOString()}') TO ('${new Date(s.getTime() + DAY).toISOString()}')`);
  }
  const perDay = Math.ceil(total / DAYS);
  const genStart = performance.now();
  for (let d = DAYS; d >= 1; d--) {
    const dayStart = new Date(today - d * DAY + 3_600_000); // leave the current day nearly empty, like early morning
    // Session s has 3 page views (≈ 3 min apart); visitors repeat ~1.3 sessions/day.
    await setupPool.query(
      `INSERT INTO telemetry.analytics_events (organization_id, project_id, application_id, event_id, ts, received_at, event_type,
         session_id, visitor_hash, environment, path, title, event_name, referrer_domain, utm_source, utm_medium, utm_campaign,
         utm_term, utm_content, country, browser, os, device, screen, language, properties)
       SELECT $1, $2, NULL, gen_random_uuid(), ts, ts, 1,
         'd${d}-s' || s, md5('d${d}-v' || (s / 13 * 10 + s % 10)), 'production',
         '/p/' || ((hashint % 200)), 'Page', NULL,
         CASE WHEN v = 0 THEN (ARRAY['google.com','bing.com','news.ycombinator.com','twitter.com','reddit.com','github.com','duckduckgo.com','facebook.com'])[1 + hashint % 8] || CASE WHEN hashint % 5 = 0 THEN '' ELSE '' END END,
         CASE WHEN v = 0 AND hashint % 4 = 0 THEN (ARRAY['newsletter','twitter','partner','ads'])[1 + s % 4] END,
         CASE WHEN v = 0 AND hashint % 4 = 0 THEN 'email' END,
         CASE WHEN v = 0 AND hashint % 4 = 0 THEN 'winter' END, NULL, NULL,
         (ARRAY['US','DE','GB','FR','PH','IN','BR','CA','JP','NL','AU','ES'])[1 + s % 12],
         (ARRAY['Chrome','Safari','Firefox','Edge','Samsung Internet'])[1 + s % 5],
         (ARRAY['Windows','macOS','iOS','Android','Linux'])[1 + s % 5],
         (ARRAY['desktop','mobile','tablet'])[1 + s % 3], '1920x1080', 'en-us', NULL
       FROM (SELECT s, v, ($3::timestamptz + ((s * 7919) % 82800) * interval '1 second' + v * interval '3 minutes') AS ts,
                    abs(hashtext(s::text || '-' || v)) AS hashint
             FROM generate_series(0, $4::int - 1) s, generate_series(0, 2) v) g`,
      [orgId, project.id, dayStart, Math.ceil(perDay / 3)],
    );
    if (d % 10 === 0) log(`generated day -${d}`);
  }
  await setupPool.query('ANALYZE telemetry.analytics_events');
  genSec = (performance.now() - genStart) / 1000;
  log(`generated page views in ${genSec.toFixed(0)} s`);

  const rollStart = performance.now();
  for (let d = DAYS; d >= 1; d--) await analytics.rollupDay(new Date(today - d * DAY));
  await setupPool.query('ANALYZE telemetry.analytics_daily');
  rollSec = (performance.now() - rollStart) / 1000;
  log(`rollups for ${DAYS} days in ${rollSec.toFixed(0)} s (${(rollSec / DAYS).toFixed(2)} s/day)`);
}
const { rows: [{ n: rawCount }] } = await pool.query(`SELECT count(*)::bigint n FROM telemetry.analytics_events`);

// 4. timings
const iso = (t: number) => new Date(t).toISOString();
const now = Date.now();
const ranges = { '7 days': 7, '30 days': 30, '90 days': 90 } as const;
type Row = { name: string; p50: number; p95: number; max: number };
const results: Row[] = [];
async function time(name: string, urlPath: string) {
  const ms: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const t = performance.now();
    const r = await app.inject({ method: 'GET', url: urlPath, headers });
    ms.push(performance.now() - t);
    if (r.statusCode !== 200) throw new Error(`${name}: ${r.statusCode} ${r.body}`);
  }
  ms.sort((a, b) => a - b);
  const row = { name, p50: ms[Math.floor(ms.length * 0.5)]!, p95: ms[Math.ceil(ms.length * 0.95) - 1]!, max: ms[ms.length - 1]! };
  results.push(row);
  log(`${name.padEnd(48)} p50 ${row.p50.toFixed(0)} ms  p95 ${row.p95.toFixed(0)} ms`);
}
const base = `/api/v1/projects/${project.id}/analytics`;
for (const [label, days] of Object.entries(ranges)) {
  const q = `from=${iso(now - days * DAY)}&to=${iso(now)}`;
  await time(`[${label}] summary (+ previous period)`, `${base}/summary?${q}`);
  await time(`[${label}] timeseries (day)`, `${base}/timeseries?${q}&unit=day`);
  for (const dim of ['path', 'referrer', 'browser', 'country', 'entry'])
    await time(`[${label}] breakdown ${dim}`, `${base}/breakdown/${dim}?${q}&limit=10`);
}
const dashboard = results.slice(); // exactly the requests the Analytics page sends for these ranges
await time('[realtime] last 30 min', `${base}/realtime`);
const q7 = `from=${iso(now - 7 * DAY)}&to=${iso(now)}`;
const extra: Row[] = [];
const before = results.length;
await time('[7 days, filtered device=mobile] summary', `${base}/summary?${q7}&device=mobile`);
await time('[7 days, filtered country=DE] breakdown path', `${base}/breakdown/path?${q7}&country=DE`);
await time('[24 hours] timeseries (hour, Asia/Manila)', `${base}/timeseries?from=${iso(now - DAY)}&to=${iso(now)}&unit=hour&tz=Asia/Manila`);
await time('[7 days] timeseries (day, Asia/Manila — raw, not used by the dashboard)', `${base}/timeseries?${q7}&unit=day&tz=Asia/Manila`);
await time('[24 hours] summary (raw)', `${base}/summary?from=${iso(now - DAY)}&to=${iso(now)}`);
await time('[7 days] funnel 3 steps', `${base}/funnel?${q7}&step=path:/p/1&step=path:/p/2&step=path:/p/3`);
extra.push(...results.slice(before));

const all95 = dashboard.map((r) => r.p95).sort((a, b) => a - b);
const worst = all95[all95.length - 1]!;
const pass = worst < 300;
const { rows: [{ size }] } = await pool.query(`SELECT pg_size_pretty(pg_database_size(current_database())) size`);

const table = (rows: Row[]) => rows.map((r) => `| ${r.name} | ${r.p50.toFixed(0)} | ${r.p95.toFixed(0)} | ${r.max.toFixed(0)} |`).join('\n');
const date = new Date().toISOString().slice(0, 10);
const file = `tests/performance/reports/analytics-${date}-${Math.round(Number(rawCount) / 1e6)}Mpv${reuse ? "-rerun" : ""}.md`;
writeFileSync(
  new URL(`../../${file}`, import.meta.url),
  `# Analytics dashboard benchmark — ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC

**Result: ${pass ? 'PASS' : 'FAIL'}** (target: P95 < 300 ms for the requests the dashboard makes, ${Number(rawCount).toLocaleString('en')} page views, PG profile)

## Setup
| | |
|---|---|
| Host | ${os.cpus()[0]?.model} · ${os.cpus().length} cores · ${Math.round(os.totalmem() / 2 ** 30)} GB RAM · ${os.platform()} ${os.release()} |
| Node | ${process.version} |
| Database | PostgreSQL (local, same host, default settings), ${size} after load |
| Data | ${Number(rawCount).toLocaleString('en')} page views over ${DAYS} days (~${Math.round(Number(rawCount) / DAYS).toLocaleString('en')}/day), 3 views/session, 200 pages, 8 referrers, 12 countries |
| Generation | ${reuse ? 'dataset reused from the previous run (`REUSE=1`); see that report for generation/rollup times' : `${genSec.toFixed(0)} s (SQL) · rollups ${rollSec.toFixed(0)} s (${(rollSec / DAYS).toFixed(2)} s per day)`} |
| Method | Each request ${iterations}× sequentially through Fastify (\`inject\`: auth, validation, serialization; no network) |

## Dashboard requests (default view, no filters)
| Request | p50 ms | p95 ms | max ms |
|---|---|---|---|
${table(dashboard)}

**Worst p95: ${worst.toFixed(0)} ms.**

## Other queries (raw events; informational)
| Request | p50 ms | p95 ms | max ms |
|---|---|---|---|
${table(results.filter((r) => !dashboard.includes(r)))}

## Notes
- Unfiltered multi-day views read daily rollups for complete days plus raw events since midnight UTC ([ADR 0009](../../../docs/adr/0009-analytics-rollups-hybrid.md)).
- Filtered views, non-UTC day buckets, funnels and journeys scan raw events: their cost grows with the range. Phase 7 (ClickHouse) targets these.
- Reproduce: \`BENCH_DATABASE_URL=postgresql://localhost:5432/moooni_bench_analytics PAGEVIEWS=${total} node tests/performance/run-analytics-benchmark.ts\`
`,
);
log(`report: ${file} — ${pass ? 'PASS' : 'FAIL'}`);
await app.close();
await prisma.$disconnect();
await pool.end();
await setupPool.end();
