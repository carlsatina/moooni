import type pg from 'pg';
import type { NormalizedEvent } from '@moooni/telemetry-schema';
import type { TenantScope } from '../types.ts';
import {
  ROLLUP_DIMENSIONS,
  type AnalyticsDimension,
  type AnalyticsFilter,
  type AnalyticsPoint,
  type AnalyticsStore,
  type AnalyticsSummary,
  type BreakdownRow,
  type FunnelStep,
  type SessionEvent,
  type SessionQuery,
  type SessionRow,
  MAX_SESSION_EVENTS,
} from '../analytics-types.ts';

const NIL = '00000000-0000-0000-0000-000000000000';
const DAY = 86_400_000;

/** Column for each filterable / groupable dimension. */
export const COL: Record<Exclude<AnalyticsDimension, 'entry' | 'exit' | 'event'>, string> = {
  path: 'path',
  title: 'title',
  referrer: 'referrer_domain',
  utm_source: 'utm_source',
  utm_medium: 'utm_medium',
  utm_campaign: 'utm_campaign',
  utm_term: 'utm_term',
  utm_content: 'utm_content',
  country: 'country',
  browser: 'browser',
  os: 'os',
  device: 'device',
  screen: 'screen',
  language: 'language',
};
export const FILTER_COL: [keyof AnalyticsFilter, string][] = [
  ['environment', 'environment'],
  ['path', 'path'],
  ['referrer', 'referrer_domain'],
  ['utmSource', 'utm_source'],
  ['utmMedium', 'utm_medium'],
  ['utmCampaign', 'utm_campaign'],
  ['country', 'country'],
  ['browser', 'browser'],
  ['os', 'os'],
  ['device', 'device'],
];

class Params {
  readonly values: unknown[] = [];
  add(v: unknown): string {
    this.values.push(v);
    return `$${this.values.length}`;
  }
}

function where(f: AnalyticsFilter, p: Params, alias = ''): string {
  const a = alias ? `${alias}.` : '';
  const c = [
    `${a}organization_id = ${p.add(f.organizationId)}`,
    `${a}project_id = ${p.add(f.projectId)}`,
    `${a}ts >= ${p.add(f.from)}`,
    `${a}ts < ${p.add(f.to)}`,
  ];
  if (f.applicationId) c.push(`${a}application_id = ${p.add(f.applicationId)}`);
  for (const [key, col] of FILTER_COL) {
    const v = f[key];
    if (typeof v === 'string' && v) c.push(`${a}${col} = ${p.add(v)}`);
  }
  if (f.event) c.push(`${a}event_type = 2 AND ${a}event_name = ${p.add(f.event)}`);
  return c.join(' AND ');
}

/** Rollups answer only unfiltered (or application-filtered) day-granular questions spanning ≥ 2 days. */
export function canUseRollup(f: AnalyticsFilter): boolean {
  const filtered = FILTER_COL.some(([k]) => !!f[k]) || !!f.event;
  return !filtered && f.to.getTime() - f.from.getTime() >= 2 * DAY;
}
const dayStr = (d: Date) => d.toISOString().slice(0, 10);
const toSummary = (r: Record<string, string>) => ({
  pageviews: +r.pv!,
  events: +r.ev!,
  visitors: +r.vi!,
  sessions: +r.se!,
  bounces: +r.bo!,
  totalDurationSec: +r.du!,
});
const toRow = (r: Record<string, string>): BreakdownRow => ({
  value: r.value!,
  pageviews: +r.pv!,
  events: +r.ev!,
  visitors: +r.vi!,
  sessions: +r.se!,
});

function stepMatch(s: FunnelStep, p: Params, alias = 'e'): string {
  if (s.type === 'event') return `(${alias}.event_type = 2 AND ${alias}.event_name = ${p.add(s.value)})`;
  if (s.value.endsWith('*')) return `(${alias}.event_type = 1 AND ${alias}.path LIKE ${p.add(s.value.slice(0, -1).replace(/[\\%_]/g, '\\$&') + '%')})`;
  return `(${alias}.event_type = 1 AND ${alias}.path = ${p.add(s.value)})`;
}

/** Enriched analytics payload written by ingestion into NormalizedEvent.data. */
interface AnalyticsData {
  visitorHash: string;
  path: string;
  title?: string;
  name?: string;
  referrerDomain?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
  country?: string;
  browser?: string;
  os?: string;
  device?: string;
  screen?: string;
  language?: string;
  properties?: Record<string, unknown>;
}

export class PgAnalyticsStore implements AnalyticsStore {
  readonly #pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async insert(events: NormalizedEvent[]): Promise<number> {
    if (events.length === 0) return 0;
    const cols: unknown[][] = Array.from({ length: 26 }, () => []);
    for (const e of events) {
      const d = e.data as unknown as AnalyticsData;
      const row = [
        e.organizationId,
        e.projectId,
        e.applicationId,
        e.eventId,
        new Date(e.ts).toISOString(),
        new Date(e.receivedAt).toISOString(),
        e.eventType === 'PAGE_VIEW' ? 1 : 2,
        e.sessionId ?? d.visitorHash,
        d.visitorHash,
        e.environment,
        d.path,
        d.title ?? null,
        d.name ?? null,
        d.referrerDomain ?? null,
        d.utmSource ?? null,
        d.utmMedium ?? null,
        d.utmCampaign ?? null,
        d.utmTerm ?? null,
        d.utmContent ?? null,
        d.country ?? null,
        d.browser ?? null,
        d.os ?? null,
        d.device ?? null,
        d.screen ?? null,
        d.language ?? null,
        d.properties ? JSON.stringify(d.properties) : null,
      ];
      row.forEach((v, i) => cols[i]!.push(v));
    }
    const types = ['uuid', 'uuid', 'uuid', 'uuid', 'timestamptz', 'timestamptz', 'smallint', ...Array(19).fill('text')];
    const res = await this.#pool.query(
      `INSERT INTO telemetry.analytics_events (organization_id, project_id, application_id, event_id, ts, received_at, event_type,
         session_id, visitor_hash, environment, path, title, event_name, referrer_domain, utm_source, utm_medium, utm_campaign,
         utm_term, utm_content, country, browser, os, device, screen, language, properties)
       SELECT ${types.map((_, i) => (i === 25 ? `a${i + 1}::jsonb` : `a${i + 1}`)).join(', ')}
       FROM unnest(${types.map((t, i) => `$${i + 1}::${t}[]`).join(', ')}) AS t(${types.map((_, i) => `a${i + 1}`).join(', ')})
       ON CONFLICT DO NOTHING`,
      cols,
    );
    return res.rowCount ?? 0;
  }

  /**
   * Long unfiltered ranges read complete past UTC days from the daily rollups and everything since
   * the last rollup boundary (midnight UTC today) from raw events, so fresh data is always visible.
   */
  #split(f: AnalyticsFilter): { rollup: { firstDay: string; lastDay: string } | null; raw: AnalyticsFilter | null } {
    if (!canUseRollup(f)) return { rollup: null, raw: f };
    const today = Math.floor(Date.now() / DAY) * DAY;
    const boundary = Math.min(today, Math.floor(f.to.getTime() / DAY) * DAY);
    const firstDayStart = Math.floor(f.from.getTime() / DAY) * DAY;
    if (boundary <= firstDayStart) return { rollup: null, raw: f };
    const rawFrom = new Date(Math.max(boundary, f.from.getTime()));
    return {
      rollup: { firstDay: dayStr(new Date(firstDayStart)), lastDay: dayStr(new Date(boundary - DAY)) },
      raw: rawFrom < f.to ? { ...f, from: rawFrom } : null,
    };
  }

  #rollupWhere(f: AnalyticsFilter, r: { firstDay: string; lastDay: string }, p: Params, dimension: string): string {
    return `organization_id = ${p.add(f.organizationId)} AND project_id = ${p.add(f.projectId)}
      AND day BETWEEN ${p.add(r.firstDay)} AND ${p.add(r.lastDay)} AND dimension = ${p.add(dimension)}
      ${f.applicationId ? `AND application_id = ${p.add(f.applicationId)}` : ''}`;
  }

  async summary(f: AnalyticsFilter): Promise<AnalyticsSummary> {
    const { rollup, raw } = this.#split(f);
    const parts: Promise<Omit<AnalyticsSummary, 'source'>>[] = [];
    if (rollup) {
      const p = new Params();
      parts.push(
        this.#pool
          .query(
            `SELECT coalesce(sum(pageviews),0)::bigint pv, coalesce(sum(events),0)::bigint ev, coalesce(sum(visitors),0)::bigint vi,
                    coalesce(sum(sessions),0)::bigint se, coalesce(sum(bounces),0)::bigint bo, coalesce(sum(duration_sec),0)::bigint du
             FROM telemetry.analytics_daily WHERE ${this.#rollupWhere(f, rollup, p, '')}`,
            p.values,
          )
          .then(({ rows }) => toSummary(rows[0]!)),
      );
    }
    if (raw) {
      const p = new Params();
      const w = where(raw, p);
      parts.push(
        this.#pool
          .query(
            `WITH s AS (
               SELECT session_id, count(*) FILTER (WHERE event_type = 1) pv, count(*) FILTER (WHERE event_type = 2) ev,
                      extract(epoch FROM max(ts) - min(ts)) dur
               FROM telemetry.analytics_events WHERE ${w} GROUP BY session_id)
             SELECT coalesce(sum(pv),0)::bigint pv, coalesce(sum(ev),0)::bigint ev, count(*)::bigint se,
                    count(*) FILTER (WHERE pv <= 1)::bigint bo, coalesce(sum(dur),0)::bigint du,
                    -- GROUP BY (hash aggregate) instead of count(DISTINCT), which sorts and spills to disk on large days
                    (SELECT count(*) FROM (SELECT visitor_hash FROM telemetry.analytics_events WHERE ${w} GROUP BY visitor_hash) v)::bigint vi
             FROM s`,
            p.values,
          )
          .then(({ rows }) => toSummary(rows[0]!)),
      );
    }
    const res = await Promise.all(parts);
    const sum = (k: keyof Omit<AnalyticsSummary, 'source'>) => res.reduce((a, r) => a + r[k], 0);
    return {
      pageviews: sum('pageviews'),
      events: sum('events'),
      visitors: sum('visitors'),
      sessions: sum('sessions'),
      bounces: sum('bounces'),
      totalDurationSec: sum('totalDurationSec'),
      source: rollup ? 'rollup' : 'raw',
    };
  }

  async timeseries(f: AnalyticsFilter, unit: 'hour' | 'day', tz = 'UTC'): Promise<AnalyticsPoint[]> {
    // Rollup days are UTC days, so they can only serve UTC day buckets.
    const { rollup, raw } = unit === 'day' && tz === 'UTC' ? this.#split(f) : { rollup: null, raw: f };
    const out: AnalyticsPoint[] = [];
    if (rollup) {
      const p = new Params();
      const { rows } = await this.#pool.query(
        `SELECT day::text AS day, sum(pageviews)::bigint pv, sum(visitors)::bigint vi, sum(sessions)::bigint se
         FROM telemetry.analytics_daily WHERE ${this.#rollupWhere(f, rollup, p, '')} GROUP BY day ORDER BY day`,
        p.values,
      );
      out.push(...rows.map((r) => ({ ts: `${r.day as string}T00:00:00.000Z`, pageviews: +r.pv, visitors: +r.vi, sessions: +r.se })));
    }
    if (raw) {
      const p = new Params();
      const w = where(raw, p);
      const tzp = p.add(tz);
      const { rows } = await this.#pool.query(
        `SELECT date_trunc('${unit}', ts AT TIME ZONE ${tzp}) AT TIME ZONE ${tzp} AS bucket,
                count(*) FILTER (WHERE event_type = 1)::bigint pv, count(DISTINCT visitor_hash)::bigint vi, count(DISTINCT session_id)::bigint se
         FROM telemetry.analytics_events WHERE ${w} GROUP BY 1 ORDER BY 1`,
        p.values,
      );
      out.push(...rows.map((r) => ({ ts: (r.bucket as Date).toISOString(), pageviews: +r.pv, visitors: +r.vi, sessions: +r.se })));
    }
    return out;
  }

  async breakdown(f: AnalyticsFilter, dimension: AnalyticsDimension, limit: number): Promise<BreakdownRow[]> {
    const lim = Math.min(Math.max(limit, 1), 500);
    const { rollup, raw } = ROLLUP_DIMENSIONS.includes(dimension) ? this.#split(f) : { rollup: null, raw: f };
    const parts: Promise<BreakdownRow[]>[] = [];
    // When merging two sources each side fetches more rows so the merged top N stays accurate in practice.
    const fetch = rollup && raw ? Math.min(lim * 5, 1000) : lim;
    if (rollup) {
      const p = new Params();
      parts.push(
        this.#pool
          .query(
            `SELECT value, sum(pageviews)::bigint pv, sum(events)::bigint ev, sum(visitors)::bigint vi, sum(sessions)::bigint se
             FROM telemetry.analytics_daily WHERE ${this.#rollupWhere(f, rollup, p, dimension)}
             GROUP BY value ORDER BY ${dimension === 'event' ? 'ev' : 'pv'} DESC, vi DESC LIMIT ${fetch}`,
            p.values,
          )
          .then(({ rows }) => rows.map(toRow)),
      );
    }
    if (raw) parts.push(this.#rawBreakdown(raw, dimension, fetch));
    const results = await Promise.all(parts);
    if (results.length === 1) return results[0]!;
    const merged = new Map<string, BreakdownRow>();
    for (const r of results.flat()) {
      const m = merged.get(r.value);
      if (!m) merged.set(r.value, { ...r });
      else {
        m.pageviews += r.pageviews;
        m.events += r.events;
        m.visitors += r.visitors;
        m.sessions += r.sessions;
      }
    }
    const key = dimension === 'event' ? 'events' : 'pageviews';
    return [...merged.values()].sort((a, b) => b[key] - a[key] || b.visitors - a.visitors).slice(0, lim);
  }

  async #rawBreakdown(f: AnalyticsFilter, dimension: AnalyticsDimension, lim: number): Promise<BreakdownRow[]> {
    const p = new Params();
    const w = where(f, p);
    let sql: string;
    if (dimension === 'entry' || dimension === 'exit') {
      sql = `WITH s AS (
               SELECT DISTINCT ON (session_id) session_id, visitor_hash, path FROM telemetry.analytics_events
               WHERE ${w} AND event_type = 1 ORDER BY session_id, ts ${dimension === 'entry' ? 'ASC' : 'DESC'})
             SELECT path AS value, count(*)::bigint pv, 0::bigint ev, count(DISTINCT visitor_hash)::bigint vi, count(*)::bigint se
             FROM s GROUP BY path ORDER BY pv DESC LIMIT ${lim}`;
    } else if (dimension === 'event') {
      sql = `SELECT event_name AS value, 0::bigint pv, count(*)::bigint ev, count(DISTINCT visitor_hash)::bigint vi, count(DISTINCT session_id)::bigint se
             FROM telemetry.analytics_events WHERE ${w} AND event_type = 2 GROUP BY event_name ORDER BY ev DESC LIMIT ${lim}`;
    } else {
      const col = COL[dimension];
      sql = `SELECT ${col} AS value, count(*) FILTER (WHERE event_type = 1)::bigint pv, count(*) FILTER (WHERE event_type = 2)::bigint ev,
                    count(DISTINCT visitor_hash)::bigint vi, count(DISTINCT session_id)::bigint se
             FROM telemetry.analytics_events WHERE ${w} AND ${col} IS NOT NULL
             GROUP BY ${col} ORDER BY pv DESC, vi DESC LIMIT ${lim}`;
    }
    const { rows } = await this.#pool.query(sql, p.values);
    return rows.map(toRow);
  }

  async realtime(scope: TenantScope & { applicationId?: string }) {
    const now = Date.now();
    const f: AnalyticsFilter = { ...scope, from: new Date(now - 30 * 60_000), to: new Date(now + 60_000) };
    // Each query gets its own parameter list: PostgreSQL rejects parameters a statement does not use.
    const q = (build: (w: string, p: Params) => string) => {
      const p = new Params();
      const sql = build(where(f, p), p);
      return this.#pool.query(sql, p.values).then((r) => r.rows);
    };
    const [[totals], series, pages, referrers, countries] = await Promise.all([
      q((w, p) => `SELECT count(DISTINCT visitor_hash) FILTER (WHERE ts >= ${p.add(new Date(now - 5 * 60_000))})::int vi,
                          count(*) FILTER (WHERE event_type = 1)::int pv
                   FROM telemetry.analytics_events WHERE ${w}`),
      q((w) => `SELECT date_trunc('minute', ts) m, count(*) FILTER (WHERE event_type = 1)::int pv FROM telemetry.analytics_events WHERE ${w} GROUP BY 1 ORDER BY 1`),
      q((w) => `SELECT path value, count(DISTINCT visitor_hash)::int vi FROM telemetry.analytics_events WHERE ${w} AND event_type = 1 GROUP BY 1 ORDER BY 2 DESC LIMIT 10`),
      q((w) => `SELECT referrer_domain value, count(DISTINCT visitor_hash)::int vi FROM telemetry.analytics_events WHERE ${w} AND referrer_domain IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 10`),
      q((w) => `SELECT country value, count(DISTINCT visitor_hash)::int vi FROM telemetry.analytics_events WHERE ${w} AND country IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 10`),
    ]);
    const top = (rows: Record<string, unknown>[]) => rows.map((r) => ({ value: r.value as string, visitors: r.vi as number }));
    return {
      visitors: totals?.vi ?? 0,
      pageviews: totals?.pv ?? 0,
      series: series.map((r) => ({ ts: (r.m as Date).toISOString(), pageviews: r.pv as number })),
      pages: top(pages),
      referrers: top(referrers),
      countries: top(countries),
    };
  }

  async funnel(f: AnalyticsFilter, steps: FunnelStep[], windowMinutes: number) {
    if (steps.length < 2 || steps.length > 8) throw new Error('A funnel needs 2 to 8 steps');
    const p = new Params();
    const w = where(f, p);
    const win = p.add(windowMinutes);
    const ctes = [`e AS (SELECT session_id, ts, event_type, path, event_name FROM telemetry.analytics_events WHERE ${w})`];
    ctes.push(`s0 AS (SELECT e.session_id, min(e.ts) AS t, min(e.ts) AS start FROM e WHERE ${stepMatch(steps[0]!, p)} GROUP BY e.session_id)`);
    for (let i = 1; i < steps.length; i++) {
      ctes.push(
        `s${i} AS (SELECT e.session_id, min(e.ts) AS t, min(prev.start) AS start FROM e JOIN s${i - 1} prev USING (session_id)
          WHERE ${stepMatch(steps[i]!, p)} AND e.ts >= prev.t AND e.ts <= prev.start + (${win}::int * interval '1 minute')
          GROUP BY e.session_id)`,
      );
    }
    const select = steps.map((_, i) => `(SELECT count(*) FROM s${i})::int AS c${i}`).join(', ');
    const { rows } = await this.#pool.query(`WITH ${ctes.join(',\n')} SELECT ${select}`, p.values);
    return steps.map((_, i) => ({ step: i, sessions: rows[0]![`c${i}`] as number }));
  }

  async journeys(f: AnalyticsFilter, limit: number) {
    const p = new Params();
    const w = where(f, p);
    const { rows } = await this.#pool.query(
      `WITH v AS (
         SELECT session_id, path, lead(path) OVER (PARTITION BY session_id ORDER BY ts) AS nxt
         FROM telemetry.analytics_events WHERE ${w} AND event_type = 1)
       SELECT path AS "from", nxt AS "to", count(DISTINCT session_id)::int AS sessions
       FROM v WHERE nxt IS NOT NULL AND nxt <> path GROUP BY 1, 2 ORDER BY 3 DESC LIMIT ${Math.min(Math.max(limit, 1), 200)}`,
      p.values,
    );
    return rows as { from: string; to: string; sessions: number }[];
  }

  async sessions(q: SessionQuery): Promise<{ items: SessionRow[]; total: number }> {
    const p = new Params();
    let match = where(q, p);
    if (q.search) {
      const like = p.add(`%${q.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      match += ` AND (${['path', 'title', 'event_name', 'referrer_domain', 'country', 'browser', 'os', 'device'].map((c) => `${c} ILIKE ${like}`).join(' OR ')})`;
    }
    const matchParams = p.values.length;
    // Whole sessions (every event in the range), for the sessions that have a matching event.
    const base = [`a.organization_id = ${p.add(q.organizationId)}`, `a.project_id = ${p.add(q.projectId)}`, `a.ts >= ${p.add(q.from)}`, `a.ts < ${p.add(q.to)}`];
    if (q.applicationId) base.push(`a.application_id = ${p.add(q.applicationId)}`);
    const after = q.after ? `WHERE (last_seen, session_id) < (${p.add(q.after.lastSeen)}::timestamptz, ${p.add(q.after.sessionId)})` : '';
    const limit = Math.min(Math.max(q.limit, 1), 200);
    const { rows } = await this.#pool.query(
      `WITH m AS (SELECT DISTINCT session_id FROM telemetry.analytics_events WHERE ${match}),
       s AS (
         SELECT a.session_id, min(a.ts) AS first_seen, max(a.ts) AS last_seen,
           count(*) FILTER (WHERE a.event_type = 1)::int AS pageviews, count(*) FILTER (WHERE a.event_type = 2)::int AS events,
           (array_agg(a.path ORDER BY a.ts) FILTER (WHERE a.event_type = 1))[1] AS entry,
           (array_agg(a.path ORDER BY a.ts DESC) FILTER (WHERE a.event_type = 1))[1] AS exit,
           (array_agg(a.referrer_domain ORDER BY a.ts) FILTER (WHERE a.referrer_domain IS NOT NULL))[1] AS referrer,
           (array_agg(a.country ORDER BY a.ts))[1] AS country, (array_agg(a.browser ORDER BY a.ts))[1] AS browser,
           (array_agg(a.os ORDER BY a.ts))[1] AS os, (array_agg(a.device ORDER BY a.ts))[1] AS device
         FROM telemetry.analytics_events a JOIN m USING (session_id)
         WHERE ${base.join(' AND ')}
         GROUP BY a.session_id)
       SELECT *, (SELECT count(*) FROM m)::int AS total FROM s ${after} ORDER BY last_seen DESC, session_id DESC LIMIT ${limit}`,
      p.values,
    );
    let total = (rows[0]?.total as number | undefined) ?? 0;
    if (!rows.length) {
      const { rows: c } = await this.#pool.query(`SELECT count(DISTINCT session_id)::int n FROM telemetry.analytics_events WHERE ${match}`, p.values.slice(0, matchParams));
      total = c[0]?.n ?? 0;
    }
    return {
      total,
      items: rows.map((r) => ({
        sessionId: r.session_id,
        firstSeen: (r.first_seen as Date).toISOString(),
        lastSeen: (r.last_seen as Date).toISOString(),
        pageviews: r.pageviews,
        events: r.events,
        durationSec: Math.round(((r.last_seen as Date).getTime() - (r.first_seen as Date).getTime()) / 1000),
        entry: r.entry ?? null,
        exit: r.exit ?? null,
        referrer: r.referrer ?? null,
        country: r.country ?? null,
        browser: r.browser ?? null,
        os: r.os ?? null,
        device: r.device ?? null,
      })),
    };
  }

  async sessionEvents(scope: TenantScope & { from: Date; to: Date }, sessionId: string): Promise<SessionEvent[]> {
    const { rows } = await this.#pool.query(
      `SELECT ts, event_type, path, title, event_name, referrer_domain, properties FROM telemetry.analytics_events
       WHERE organization_id = $1 AND project_id = $2 AND session_id = $3 AND ts >= $4 AND ts < $5
       ORDER BY ts, event_id LIMIT ${MAX_SESSION_EVENTS}`,
      [scope.organizationId, scope.projectId, sessionId, scope.from, scope.to],
    );
    return rows.map((r) => ({
      ts: (r.ts as Date).toISOString(),
      type: r.event_type === 1 ? 'pageview' : 'event',
      path: r.path,
      title: r.title ?? null,
      name: r.event_name ?? null,
      referrer: r.referrer_domain ?? null,
      properties: (r.properties as Record<string, unknown> | null) ?? null,
    }));
  }

  async sessionSpans(scope: TenantScope & { from: Date; to: Date }, sessionIds: string[]) {
    const out = new Map<string, { first: Date; last: Date }>();
    if (!sessionIds.length) return out;
    const { rows } = await this.#pool.query(
      `SELECT session_id, min(ts) first_ts, max(ts) last_ts FROM telemetry.analytics_events
       WHERE organization_id = $1 AND project_id = $2 AND session_id = ANY($3::text[]) AND ts >= $4 AND ts < $5
       GROUP BY session_id`,
      [scope.organizationId, scope.projectId, sessionIds, scope.from, scope.to],
    );
    for (const r of rows) out.set(r.session_id as string, { first: r.first_ts as Date, last: r.last_ts as Date });
    return out;
  }

  async goals(f: AnalyticsFilter, goals: { id: string; type: 'PATH' | 'EVENT'; value: string }[]) {
    if (goals.length === 0) return [];
    const p = new Params();
    const w = where(f, p, 'a');
    const cols = goals.map(
      (g, i) =>
        `count(DISTINCT session_id) FILTER (WHERE ${stepMatch({ type: g.type === 'PATH' ? 'path' : 'event', value: g.value }, p, 'a')})::int AS g${i}`,
    );
    const { rows } = await this.#pool.query(
      `SELECT count(DISTINCT session_id)::int AS total, ${cols.join(', ')} FROM telemetry.analytics_events a WHERE ${w}`,
      p.values,
    );
    const r = rows[0]!;
    return goals.map((g, i) => ({ id: g.id, sessions: r.total as number, conversions: r[`g${i}`] as number }));
  }

  async rollupDay(day: Date): Promise<number> {
    const start = new Date(Math.floor(day.getTime() / DAY) * DAY);
    const end = new Date(start.getTime() + DAY);
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      // A busy day can take longer than the pool's interactive statement timeout; this is background work.
      await client.query(`SET LOCAL statement_timeout = '15min'`);
      await client.query('DELETE FROM telemetry.analytics_daily WHERE day = $1', [dayStr(start)]);
      const res = await client.query(
        `WITH ev AS (
           SELECT organization_id, project_id, coalesce(application_id, '${NIL}'::uuid) AS app, session_id, visitor_hash, ts,
                  event_type, path, event_name, referrer_domain, utm_source, utm_medium, utm_campaign, country, browser, os, device
           FROM telemetry.analytics_events WHERE ts >= $1 AND ts < $2),
         sess AS (
           SELECT organization_id, project_id, app, session_id, min(visitor_hash) AS vh,
                  count(*) FILTER (WHERE event_type = 1) AS pv,
                  extract(epoch FROM max(ts) - min(ts))::bigint AS dur,
                  (array_agg(path ORDER BY ts) FILTER (WHERE event_type = 1))[1] AS entry,
                  (array_agg(path ORDER BY ts DESC) FILTER (WHERE event_type = 1))[1] AS exit
           FROM ev GROUP BY 1, 2, 3, 4),
         dims AS (
           SELECT ev.organization_id, ev.project_id, ev.app, d.dim, d.val, ev.session_id, ev.visitor_hash, ev.event_type
           FROM ev CROSS JOIN LATERAL (VALUES
             ('', ''), ('path', CASE WHEN ev.event_type = 1 THEN ev.path END), ('referrer', ev.referrer_domain),
             ('utm_source', ev.utm_source), ('utm_medium', ev.utm_medium), ('utm_campaign', ev.utm_campaign),
             ('country', ev.country), ('browser', ev.browser), ('os', ev.os), ('device', ev.device),
             ('event', CASE WHEN ev.event_type = 2 THEN ev.event_name END)) AS d(dim, val)
           WHERE d.val IS NOT NULL),
         agg AS (
           SELECT organization_id, project_id, app, dim, val,
                  count(*) FILTER (WHERE event_type = 1) AS pageviews, count(*) FILTER (WHERE event_type = 2) AS events,
                  count(DISTINCT visitor_hash) AS visitors, count(DISTINCT session_id) AS sessions
           FROM dims GROUP BY 1, 2, 3, 4, 5),
         sagg AS (
           SELECT x.project_id, x.app, x.dim, x.val, count(*) FILTER (WHERE s.pv <= 1) AS bounces, coalesce(sum(s.dur), 0) AS dur
           FROM (SELECT DISTINCT project_id, app, dim, val, session_id FROM dims) x
           JOIN sess s USING (project_id, app, session_id) GROUP BY 1, 2, 3, 4),
         ee AS (
           SELECT organization_id, project_id, app, d.dim, d.val, count(*) AS pageviews, 0::bigint AS events,
                  count(DISTINCT vh) AS visitors, count(*) AS sessions,
                  count(*) FILTER (WHERE pv <= 1) AS bounces, coalesce(sum(dur), 0) AS dur
           FROM sess CROSS JOIN LATERAL (VALUES ('entry', entry), ('exit', exit)) AS d(dim, val)
           WHERE d.val IS NOT NULL GROUP BY 1, 2, 3, 4, 5)
         INSERT INTO telemetry.analytics_daily
           (organization_id, project_id, application_id, day, dimension, value, pageviews, events, visitors, sessions, bounces, duration_sec)
         SELECT a.organization_id, a.project_id, a.app, $3::date, a.dim, a.val, a.pageviews, a.events, a.visitors, a.sessions,
                coalesce(s.bounces, 0), coalesce(s.dur, 0)
         FROM agg a LEFT JOIN sagg s USING (project_id, app, dim, val)
         UNION ALL
         SELECT organization_id, project_id, app, $3::date, dim, val, pageviews, events, visitors, sessions, bounces, dur FROM ee`,
        [start, end, dayStr(start)],
      );
      await client.query('COMMIT');
      return res.rowCount ?? 0;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
