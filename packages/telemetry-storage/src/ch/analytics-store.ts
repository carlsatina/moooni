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
import { COL, FILTER_COL, canUseRollup } from '../pg/analytics-store.ts';
import { type ClickHouseClient, Params, chTime, iso, rows } from './client.ts';
import { dedupToken, freshEvents } from './dedup.ts';

const NIL = '00000000-0000-0000-0000-000000000000';
const DAY = 86_400_000;
const dayStr = (d: Date) => d.toISOString().slice(0, 10);

function where(f: AnalyticsFilter, p: Params): string {
  const c = [
    `organization_id = ${p.add(f.organizationId, 'UUID')}`,
    `project_id = ${p.add(f.projectId, 'UUID')}`,
    `ts >= ${p.time(f.from)}`,
    `ts < ${p.time(f.to)}`,
  ];
  if (f.applicationId) c.push(`application_id = ${p.add(f.applicationId, 'UUID')}`);
  for (const [key, col] of FILTER_COL) {
    const v = f[key];
    if (typeof v === 'string' && v) c.push(`${col} = ${p.add(v, 'String')}`);
  }
  if (f.event) c.push(`event_type = 2 AND event_name = ${p.add(f.event, 'String')}`);
  return c.join(' AND ');
}

function stepMatch(s: FunnelStep, p: Params): string {
  if (s.type === 'event') return `(event_type = 2 AND event_name = ${p.add(s.value, 'String')})`;
  if (s.value.endsWith('*')) return `(event_type = 1 AND startsWith(path, ${p.add(s.value.slice(0, -1), 'String')}))`;
  return `(event_type = 1 AND path = ${p.add(s.value, 'String')})`;
}

const toRow = (r: Record<string, unknown>): BreakdownRow => ({
  value: r.value as string,
  pageviews: Number(r.pv),
  events: Number(r.ev),
  visitors: Number(r.vi),
  sessions: Number(r.se),
});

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

/**
 * ClickHouse analytics store (ADR 0019): same queries and rollup split as PgAnalyticsStore, exact distinct counts
 * (uniqExact). Funnels and journeys are single scans with per-session arrays instead of self-joins.
 */
export class ChAnalyticsStore implements AnalyticsStore {
  readonly #ch: ClickHouseClient;
  constructor(ch: ClickHouseClient) {
    this.#ch = ch;
  }

  async insert(events: NormalizedEvent[]): Promise<number> {
    if (events.length === 0) return 0;
    const fresh = await freshEvents(this.#ch, 'analytics_events', events);
    if (fresh.length === 0) return 0;
    const values = fresh.map((e) => {
      const d = e.data as unknown as AnalyticsData;
      return {
        organization_id: e.organizationId, project_id: e.projectId, application_id: e.applicationId, event_id: e.eventId,
        ts: chTime(e.ts), received_at: chTime(e.receivedAt), event_type: e.eventType === 'PAGE_VIEW' ? 1 : 2,
        session_id: e.sessionId ?? d.visitorHash, visitor_hash: d.visitorHash, environment: e.environment ?? '', path: d.path,
        title: d.title ?? '', event_name: d.name ?? '', referrer_domain: d.referrerDomain ?? '', utm_source: d.utmSource ?? '',
        utm_medium: d.utmMedium ?? '', utm_campaign: d.utmCampaign ?? '', utm_term: d.utmTerm ?? '', utm_content: d.utmContent ?? '',
        country: d.country ?? '', browser: d.browser ?? '', os: d.os ?? '', device: d.device ?? '', screen: d.screen ?? '',
        language: d.language ?? '', properties: d.properties ? JSON.stringify(d.properties) : '',
      };
    });
    await this.#ch.insert({ table: 'analytics_events', values, format: 'JSONEachRow', clickhouse_settings: { insert_deduplication_token: dedupToken(fresh) } });
    return fresh.length;
  }

  /** As PgAnalyticsStore: whole past UTC days from the rollup, the rest (since midnight UTC) from raw events. */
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
    return `organization_id = ${p.add(f.organizationId, 'UUID')} AND project_id = ${p.add(f.projectId, 'UUID')}
      AND day >= ${p.add(r.firstDay, 'Date')} AND day <= ${p.add(r.lastDay, 'Date')} AND dimension = ${p.add(dimension, 'String')}
      ${f.applicationId ? `AND application_id = ${p.add(f.applicationId, 'UUID')}` : ''}`;
  }

  async summary(f: AnalyticsFilter): Promise<AnalyticsSummary> {
    const { rollup, raw } = this.#split(f);
    const parts: Promise<Record<string, unknown>[]>[] = [];
    if (rollup) {
      const p = new Params();
      parts.push(rows(this.#ch, `SELECT sum(pageviews) pv, sum(events) ev, sum(visitors) vi, sum(sessions) se, sum(bounces) bo, sum(duration_sec) du
        FROM analytics_daily FINAL WHERE ${this.#rollupWhere(f, rollup, p, '')}`, p));
    }
    if (raw) {
      const p = new Params();
      const w = where(raw, p);
      // Never alias an outer aggregate with an inner column's name: ClickHouse aliases are global to the query.
      parts.push(rows(this.#ch, `SELECT sum(s_pv) pv, sum(s_ev) ev, count() se, countIf(s_pv <= 1) bo, sum(s_dur) du,
          (SELECT uniqExact(visitor_hash) FROM analytics_events WHERE ${w}) vi
        FROM (SELECT session_id, countIf(event_type = 1) s_pv, countIf(event_type = 2) s_ev,
                     toInt64(round((toUnixTimestamp64Milli(max(ts)) - toUnixTimestamp64Milli(min(ts))) / 1000)) s_dur
              FROM analytics_events WHERE ${w} GROUP BY session_id)`, p));
    }
    const res = (await Promise.all(parts)).map((r) => r[0] ?? {});
    const sum = (k: string) => res.reduce((a, r) => a + Number(r[k] ?? 0), 0);
    return { pageviews: sum('pv'), events: sum('ev'), visitors: sum('vi'), sessions: sum('se'), bounces: sum('bo'), totalDurationSec: sum('du'), source: rollup ? 'rollup' : 'raw' };
  }

  async timeseries(f: AnalyticsFilter, unit: 'hour' | 'day', tz = 'UTC'): Promise<AnalyticsPoint[]> {
    const { rollup, raw } = unit === 'day' && tz === 'UTC' ? this.#split(f) : { rollup: null, raw: f };
    const out: AnalyticsPoint[] = [];
    if (rollup) {
      const p = new Params();
      const r = await rows(this.#ch, `SELECT toString(day) d, sum(pageviews) pv, sum(visitors) vi, sum(sessions) se
        FROM analytics_daily FINAL WHERE ${this.#rollupWhere(f, rollup, p, '')} GROUP BY day ORDER BY day`, p);
      out.push(...r.map((x) => ({ ts: `${x.d as string}T00:00:00.000Z`, pageviews: Number(x.pv), visitors: Number(x.vi), sessions: Number(x.se) })));
    }
    if (raw) {
      const p = new Params();
      const w = where(raw, p);
      const fn = unit === 'hour' ? 'toStartOfHour' : 'toStartOfDay';
      const r = await rows(this.#ch, `SELECT toUnixTimestamp(${fn}(ts, ${p.add(tz, 'String')})) b, countIf(event_type = 1) pv,
          uniqExact(visitor_hash) vi, uniqExact(session_id) se
        FROM analytics_events WHERE ${w} GROUP BY b ORDER BY b`, p);
      out.push(...r.map((x) => ({ ts: iso(Number(x.b) * 1000), pageviews: Number(x.pv), visitors: Number(x.vi), sessions: Number(x.se) })));
    }
    return out;
  }

  async breakdown(f: AnalyticsFilter, dimension: AnalyticsDimension, limit: number): Promise<BreakdownRow[]> {
    const lim = Math.min(Math.max(limit, 1), 500);
    const { rollup, raw } = ROLLUP_DIMENSIONS.includes(dimension) ? this.#split(f) : { rollup: null, raw: f };
    const fetch = rollup && raw ? Math.min(lim * 5, 1000) : lim;
    const parts: Promise<BreakdownRow[]>[] = [];
    if (rollup) {
      const p = new Params();
      parts.push(
        rows(this.#ch, `SELECT value, sum(pageviews) pv, sum(events) ev, sum(visitors) vi, sum(sessions) se
          FROM analytics_daily FINAL WHERE ${this.#rollupWhere(f, rollup, p, dimension)}
          GROUP BY value ORDER BY ${dimension === 'event' ? 'ev' : 'pv'} DESC, vi DESC LIMIT ${fetch}`, p).then((r) => r.map(toRow)),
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
      const pick = dimension === 'entry' ? 'argMin' : 'argMax';
      sql = `SELECT p AS value, count() pv, 0 ev, uniqExact(vh) vi, count() se
             FROM (SELECT session_id, ${pick}(visitor_hash, ts) vh, ${pick}(path, ts) p FROM analytics_events
                   WHERE ${w} AND event_type = 1 GROUP BY session_id)
             GROUP BY p ORDER BY pv DESC LIMIT ${lim}`;
    } else if (dimension === 'event') {
      sql = `SELECT event_name AS value, 0 pv, count() ev, uniqExact(visitor_hash) vi, uniqExact(session_id) se
             FROM analytics_events WHERE ${w} AND event_type = 2 GROUP BY event_name ORDER BY ev DESC LIMIT ${lim}`;
    } else {
      const col = COL[dimension];
      sql = `SELECT ${col} AS value, countIf(event_type = 1) pv, countIf(event_type = 2) ev, uniqExact(visitor_hash) vi, uniqExact(session_id) se
             FROM analytics_events WHERE ${w} AND ${col} != '' GROUP BY ${col} ORDER BY pv DESC, vi DESC LIMIT ${lim}`;
    }
    return (await rows(this.#ch, sql, p)).map(toRow);
  }

  async realtime(scope: TenantScope & { applicationId?: string }) {
    const now = Date.now();
    const f: AnalyticsFilter = { ...scope, from: new Date(now - 30 * 60_000), to: new Date(now + 60_000) };
    const q = (build: (w: string, p: Params) => string) => {
      const p = new Params();
      return rows(this.#ch, build(where(f, p), p), p);
    };
    const [[totals], series, pages, referrers, countries] = await Promise.all([
      q((w, p) => `SELECT uniqExactIf(visitor_hash, ts >= ${p.time(now - 5 * 60_000)}) vi, countIf(event_type = 1) pv FROM analytics_events WHERE ${w}`),
      q((w) => `SELECT toUnixTimestamp(toStartOfMinute(ts)) m, countIf(event_type = 1) pv FROM analytics_events WHERE ${w} GROUP BY m ORDER BY m`),
      q((w) => `SELECT path value, uniqExact(visitor_hash) vi FROM analytics_events WHERE ${w} AND event_type = 1 GROUP BY value ORDER BY vi DESC LIMIT 10`),
      q((w) => `SELECT referrer_domain value, uniqExact(visitor_hash) vi FROM analytics_events WHERE ${w} AND referrer_domain != '' GROUP BY value ORDER BY vi DESC LIMIT 10`),
      q((w) => `SELECT country value, uniqExact(visitor_hash) vi FROM analytics_events WHERE ${w} AND country != '' GROUP BY value ORDER BY vi DESC LIMIT 10`),
    ]);
    const top = (r: Record<string, unknown>[]) => r.map((x) => ({ value: x.value as string, visitors: Number(x.vi) }));
    return {
      visitors: Number(totals?.vi ?? 0),
      pageviews: Number(totals?.pv ?? 0),
      series: series.map((x) => ({ ts: iso(Number(x.m) * 1000), pageviews: Number(x.pv) })),
      pages: top(pages),
      referrers: top(referrers),
      countries: top(countries),
    };
  }

  /**
   * Same semantics as the PostgreSQL self-join chain: a session enters at its first step-0 event (t0); step i is
   * reached by its first matching event at or after step i-1's time and no later than t0 + window.
   */
  async funnel(f: AnalyticsFilter, steps: FunnelStep[], windowMinutes: number) {
    if (steps.length < 2 || steps.length > 8) throw new Error('A funnel needs 2 to 8 steps');
    const p = new Params();
    const w = where(f, p);
    const win = `${p.add(windowMinutes, 'Int64')} * 60000`;
    const ms = 'toUnixTimestamp64Milli(ts)';
    const inner = [`minIf(${ms}, ${stepMatch(steps[0]!, p)}) m0`, `countIf(${stepMatch(steps[0]!, p)}) > 0 h0`];
    for (let i = 1; i < steps.length; i++) inner.push(`groupArrayIf(${ms}, ${stepMatch(steps[i]!, p)}) a${i}`);
    const outer = ['if(h0, m0, NULL) t0'];
    for (let i = 1; i < steps.length; i++)
      outer.push(`arrayFilter(x -> x >= t${i - 1} AND x <= t0 + ${win}, a${i}) f${i}`, `if(t${i - 1} IS NULL OR empty(f${i}), NULL, arrayMin(f${i})) t${i}`);
    const counts = steps.map((_, i) => `countIf(t${i} IS NOT NULL) c${i}`).join(', ');
    const [r] = await rows(this.#ch, `SELECT ${counts} FROM (SELECT ${outer.join(', ')}
      FROM (SELECT session_id, ${inner.join(', ')} FROM analytics_events WHERE ${w} GROUP BY session_id))`, p);
    return steps.map((_, i) => ({ step: i, sessions: Number(r?.[`c${i}`] ?? 0) }));
  }

  async journeys(f: AnalyticsFilter, limit: number) {
    const p = new Params();
    const w = where(f, p);
    const r = await rows<{ src: string; dst: string; n: number }>(
      this.#ch,
      `SELECT pr.1 src, pr.2 dst, uniqExact(session_id) n
       FROM (SELECT session_id, arraySort((x, t) -> t, groupArray(path), groupArray(ts)) ps FROM analytics_events
             WHERE ${w} AND event_type = 1 GROUP BY session_id)
       ARRAY JOIN arrayZip(arrayPopBack(ps), arrayPopFront(ps)) AS pr
       WHERE pr.1 != pr.2 GROUP BY src, dst ORDER BY n DESC LIMIT ${Math.min(Math.max(limit, 1), 200)}`,
      p,
    );
    return r.map((x) => ({ from: x.src, to: x.dst, sessions: Number(x.n) }));
  }

  async sessions(q: SessionQuery): Promise<{ items: SessionRow[]; total: number }> {
    const p = new Params();
    let match = where(q, p);
    if (q.search) {
      const needle = p.add(q.search, 'String');
      match += ` AND (${['path', 'title', 'event_name', 'referrer_domain', 'country', 'browser', 'os', 'device'].map((c) => `positionCaseInsensitiveUTF8(${c}, ${needle}) > 0`).join(' OR ')})`;
    }
    const base = [`organization_id = ${p.add(q.organizationId, 'UUID')}`, `project_id = ${p.add(q.projectId, 'UUID')}`, `ts >= ${p.time(q.from)}`, `ts < ${p.time(q.to)}`];
    if (q.applicationId) base.push(`application_id = ${p.add(q.applicationId, 'UUID')}`);
    const having = q.after
      ? `HAVING last_seen < ${p.time(q.after.lastSeen)} OR (last_seen = ${p.time(q.after.lastSeen)} AND session_id < ${p.add(q.after.sessionId, 'String')})`
      : '';
    const limit = Math.min(Math.max(q.limit, 1), 200);
    const nz = (c: string) => `nullIf(${c}, '')`;
    const [items, [count]] = await Promise.all([
      rows<Record<string, unknown>>(
        this.#ch,
        `SELECT session_id, toUnixTimestamp64Milli(min(ts)) first_ms, max(ts) last_seen, toUnixTimestamp64Milli(last_seen) last_ms,
           countIf(event_type = 1) pv, countIf(event_type = 2) ev,
           ${nz('argMinIf(path, ts, event_type = 1)')} entry, ${nz('argMaxIf(path, ts, event_type = 1)')} exit,
           ${nz("argMinIf(referrer_domain, ts, referrer_domain != '')")} referrer,
           ${nz('argMin(country, ts)')} country, ${nz('argMin(browser, ts)')} browser, ${nz('argMin(os, ts)')} os, ${nz('argMin(device, ts)')} device
         FROM analytics_events
         WHERE ${base.join(' AND ')} AND session_id IN (SELECT session_id FROM analytics_events WHERE ${match})
         GROUP BY session_id ${having}
         ORDER BY last_seen DESC, session_id DESC LIMIT ${limit}`,
        p,
      ),
      rows<{ n: number }>(this.#ch, `SELECT uniqExact(session_id) n FROM analytics_events WHERE ${match}`, p),
    ]);
    return {
      total: Number(count?.n ?? 0),
      items: items.map((r) => ({
        sessionId: r.session_id as string,
        firstSeen: new Date(Number(r.first_ms)).toISOString(),
        lastSeen: new Date(Number(r.last_ms)).toISOString(),
        pageviews: Number(r.pv),
        events: Number(r.ev),
        durationSec: Math.round((Number(r.last_ms) - Number(r.first_ms)) / 1000),
        entry: (r.entry as string | null) ?? null,
        exit: (r.exit as string | null) ?? null,
        referrer: (r.referrer as string | null) ?? null,
        country: (r.country as string | null) ?? null,
        browser: (r.browser as string | null) ?? null,
        os: (r.os as string | null) ?? null,
        device: (r.device as string | null) ?? null,
      })),
    };
  }

  async sessionSpans(scope: TenantScope & { from: Date; to: Date }, sessionIds: string[]) {
    const out = new Map<string, { first: Date; last: Date }>();
    if (!sessionIds.length) return out;
    const p = new Params();
    const r = await rows<{ sid: string; a: string; b: string }>(
      this.#ch,
      `SELECT session_id sid, toUnixTimestamp64Milli(min(ts)) a, toUnixTimestamp64Milli(max(ts)) b FROM analytics_events
       WHERE organization_id = ${p.add(scope.organizationId, 'UUID')} AND project_id = ${p.add(scope.projectId, 'UUID')}
         AND session_id IN ${p.add(sessionIds, 'Array(String)')} AND ts >= ${p.time(scope.from)} AND ts < ${p.time(scope.to)}
       GROUP BY session_id`,
      p,
    );
    for (const x of r) out.set(x.sid, { first: new Date(Number(x.a)), last: new Date(Number(x.b)) });
    return out;
  }

  async sessionEvents(scope: TenantScope & { from: Date; to: Date }, sessionId: string): Promise<SessionEvent[]> {
    const p = new Params();
    const r = await rows<Record<string, unknown>>(
      this.#ch,
      `SELECT toUnixTimestamp64Milli(ts) ms, event_type, path, title, event_name, referrer_domain, properties FROM analytics_events
       WHERE organization_id = ${p.add(scope.organizationId, 'UUID')} AND project_id = ${p.add(scope.projectId, 'UUID')}
         AND session_id = ${p.add(sessionId, 'String')} AND ts >= ${p.time(scope.from)} AND ts < ${p.time(scope.to)}
       ORDER BY ts, event_id LIMIT 1 BY event_id LIMIT ${MAX_SESSION_EVENTS}`,
      p,
    );
    return r.map((x) => {
      let properties: Record<string, unknown> | null;
      try {
        properties = x.properties ? (JSON.parse(x.properties as string) as Record<string, unknown>) : null;
      } catch {
        properties = null;
      }
      return {
        ts: new Date(Number(x.ms)).toISOString(),
        type: Number(x.event_type) === 1 ? ('pageview' as const) : ('event' as const),
        path: x.path as string,
        title: (x.title as string) || null,
        name: (x.event_name as string) || null,
        referrer: (x.referrer_domain as string) || null,
        properties,
      };
    });
  }

  async goals(f: AnalyticsFilter, goals: { id: string; type: 'PATH' | 'EVENT'; value: string }[]) {
    if (goals.length === 0) return [];
    const p = new Params();
    const w = where(f, p);
    const cols = goals.map((g, i) => `uniqExactIf(session_id, ${stepMatch({ type: g.type === 'PATH' ? 'path' : 'event', value: g.value }, p)}) g${i}`);
    const [r] = await rows(this.#ch, `SELECT uniqExact(session_id) total, ${cols.join(', ')} FROM analytics_events WHERE ${w}`, p);
    return goals.map((g, i) => ({ id: g.id, sessions: Number(r?.total ?? 0), conversions: Number(r?.[`g${i}`] ?? 0) }));
  }

  /** Recomputes the day's rollup rows; they replace the previous computation (higher version, read with FINAL). */
  async rollupDay(day: Date): Promise<number> {
    const start = Math.floor(day.getTime() / DAY) * DAY;
    const p = new Params();
    const from = p.time(start);
    const to = p.time(start + DAY);
    const d = p.add(dayStr(new Date(start)), 'Date');
    const version = p.add(Date.now(), 'UInt64');
    const ev = `SELECT organization_id, project_id, ifNull(application_id, toUUID('${NIL}')) app, session_id, visitor_hash, ts, event_type,
                  path, event_name, referrer_domain, utm_source, utm_medium, utm_campaign, country, browser, os, device
                FROM analytics_events WHERE ts >= ${from} AND ts < ${to}`;
    const sess = `SELECT project_id, app, session_id, any(organization_id) org, min(visitor_hash) vh, countIf(event_type = 1) pv,
                    toInt64(round((toUnixTimestamp64Milli(max(ts)) - toUnixTimestamp64Milli(min(ts))) / 1000)) dur,
                    argMinIf(path, ts, event_type = 1) entry, argMaxIf(path, ts, event_type = 1) exit, countIf(event_type = 1) > 0 has_pv
                  FROM (${ev}) GROUP BY project_id, app, session_id`;
    const dims = `SELECT organization_id, project_id, app, d.1 dim, d.2 val, session_id, visitor_hash, event_type
                  FROM (${ev}) ARRAY JOIN [
                    ('', '', 1), ('path', path, event_type = 1), ('referrer', referrer_domain, referrer_domain != ''),
                    ('utm_source', utm_source, utm_source != ''), ('utm_medium', utm_medium, utm_medium != ''),
                    ('utm_campaign', utm_campaign, utm_campaign != ''), ('country', country, country != ''),
                    ('browser', browser, browser != ''), ('os', os, os != ''), ('device', device, device != ''),
                    ('event', event_name, event_type = 2)] AS d
                  WHERE d.3`;
    await this.#ch.command({
      query: `INSERT INTO analytics_daily (organization_id, project_id, application_id, day, dimension, value, pageviews, events,
                visitors, sessions, bounces, duration_sec, version)
        SELECT a.organization_id, a.project_id, a.app, ${d}, a.dim, a.val, a.pageviews, a.events, a.visitors, a.sessions, s.bounces, s.dur_sum, ${version}
        FROM (SELECT organization_id, project_id, app, dim, val, countIf(event_type = 1) pageviews, countIf(event_type = 2) events,
                     uniqExact(visitor_hash) visitors, uniqExact(session_id) sessions
              FROM (${dims}) GROUP BY organization_id, project_id, app, dim, val) a
        LEFT JOIN (SELECT x.project_id, x.app, x.dim, x.val, countIf(s.pv <= 1) bounces, sum(s.dur) dur_sum
                   FROM (SELECT DISTINCT project_id, app, dim, val, session_id FROM (${dims})) x
                   INNER JOIN (${sess}) s ON s.project_id = x.project_id AND s.app = x.app AND s.session_id = x.session_id
                   GROUP BY x.project_id, x.app, x.dim, x.val) s
          ON s.project_id = a.project_id AND s.app = a.app AND s.dim = a.dim AND s.val = a.val
        UNION ALL
        SELECT org, project_id, app, ${d}, e.1, e.2, count(), 0, uniqExact(vh), count(), countIf(pv <= 1), sum(dur), ${version}
        FROM (${sess}) ARRAY JOIN [('entry', entry), ('exit', exit)] AS e
        WHERE has_pv GROUP BY org, project_id, app, e.1, e.2`,
      query_params: p.values,
      clickhouse_settings: { join_use_nulls: 0 },
    });
    const [r] = await rows<{ n: number }>(this.#ch, 'SELECT count() n FROM analytics_daily FINAL WHERE day = {d:Date}', { d: dayStr(new Date(start)) });
    return Number(r?.n ?? 0);
  }
}
