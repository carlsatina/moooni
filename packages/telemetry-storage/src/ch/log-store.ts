import { createHash } from 'node:crypto';
import { decodeCursor, encodeCursor } from '@moooni/shared';
import type { NormalizedEvent } from '@moooni/telemetry-schema';
import type { HistogramBucket, LogQuery, LogRecord, LogStore, Page, TailQuery, TenantScope } from '../types.ts';
import { splitSlots, volumeOnly } from '../pg/log-store.ts';
import { type ClickHouseClient, Params, chTime, iso, nz, rows } from './client.ts';

const MAX_LIMIT = 500;
const NICE = [1, 5, 10, 30, 60, 300, 600, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86400];

/**
 * Search terms as whole tokens, like PostgreSQL's plainto_tsquery('simple', …): every term must occur. ClickHouse
 * tokens are runs of ASCII letters/digits or any non-ASCII bytes, so split the same way (lower-cased; the token
 * bloom-filter index is built on lower(message)).
 */
export function searchTokens(s: string): string[] {
  return [...new Set(s.toLowerCase().split(/[^a-z0-9\u0080-\u{10ffff}]+/u).filter(Boolean))];
}

type Filter = Omit<LogQuery, 'cursor' | 'limit'>;

function where(q: Filter, p: Params): string {
  const c = [
    `organization_id = ${p.add(q.organizationId, 'UUID')}`,
    `project_id = ${p.add(q.projectId, 'UUID')}`,
    `ts >= ${p.time(q.from)}`,
    `ts < ${p.time(q.to)}`,
  ];
  if (q.minSeverity) c.push(`severity >= ${p.add(q.minSeverity, 'UInt8')}`);
  if (q.severities?.length) c.push(`severity IN ${p.add(q.severities, 'Array(UInt8)')}`);
  if (q.services?.length) c.push(`service IN ${p.add(q.services, 'Array(String)')}`);
  if (q.environment) c.push(`environment = ${p.add(q.environment, 'String')}`);
  if (q.applicationId) c.push(`application_id = ${p.add(q.applicationId, 'UUID')}`);
  if (q.hostId) c.push(`host_id = ${p.add(q.hostId, 'String')}`);
  if (q.containerId) c.push(`container_id = ${p.add(q.containerId, 'String')}`);
  if (q.traceId) c.push(`trace_id = ${p.add(q.traceId, 'String')}`);
  if (q.requestId) c.push(`request_id = ${p.add(q.requestId, 'String')}`);
  if (q.search?.trim()) {
    const toks = searchTokens(q.search);
    if (toks.length) for (const t of toks) c.push(`hasToken(lower(message), ${p.add(t, 'String')})`);
    else c.push('0'); // only punctuation: PostgreSQL matches nothing either
  }
  if (q.attributes)
    for (const [k, v] of Object.entries(q.attributes)) {
      // As PostgreSQL ->>: strings compare by value, other JSON values by their text.
      const key = p.add(k, 'String');
      c.push(`if(JSONType(attributes, ${key}) = 'String', JSONExtractString(attributes, ${key}), JSONExtractRaw(attributes, ${key})) = ${p.add(v, 'String')}`);
    }
  return c.join(' AND ');
}

function volumeWhere(q: { organizationId: string; projectId?: string | null } & Partial<Omit<Filter, "projectId">>, from: Date, to: Date, p: Params): string {
  const c = [`organization_id = ${p.add(q.organizationId, 'UUID')}`, `slot >= toDateTime(${p.time(from)})`, `slot < toDateTime(${p.time(to)})`];
  if (q.projectId) c.push(`project_id = ${p.add(q.projectId, 'UUID')}`);
  if (q.minSeverity) c.push(`severity >= ${p.add(q.minSeverity, 'UInt8')}`);
  if (q.severities?.length) c.push(`severity IN ${p.add(q.severities, 'Array(UInt8)')}`);
  if (q.services?.length) c.push(`service IN ${p.add(q.services, 'Array(String)')}`);
  if (q.environment) c.push(`environment = ${p.add(q.environment, 'String')}`);
  return c.join(' AND ');
}

const COLUMNS = `toString(event_id) AS eid, toUnixTimestamp64Milli(ts) AS ts_ms, toUnixTimestamp64Milli(received_at) AS received_ms,
  severity, toString(application_id) AS aid, service, environment, release, host_id, container_id, session_id,
  request_id, trace_id, span_id, message, attributes`;

function toRecord(r: Record<string, unknown>): LogRecord {
  return {
    eventId: r.eid as string,
    ts: iso(r.ts_ms as number),
    receivedAt: iso(r.received_ms as number),
    severity: Number(r.severity),
    applicationId: nz(r.aid),
    service: nz(r.service),
    environment: nz(r.environment),
    release: nz(r.release),
    hostId: nz(r.host_id),
    containerId: nz(r.container_id),
    sessionId: nz(r.session_id),
    requestId: nz(r.request_id),
    traceId: nz(r.trace_id),
    spanId: nz(r.span_id),
    message: r.message as string,
    attributes: JSON.parse((r.attributes as string) || '{}') as Record<string, unknown>,
  };
}

/**
 * ClickHouse log store (ADR 0019). Idempotent like the PostgreSQL store: a batch first looks up which of its event ids
 * already exist (bloom-filter index, bounded by the batch's time range) and writes only new rows, so the count and the
 * log_volume rollup stay exact on retries. A retried identical block is also dropped by the insert deduplication
 * token, and ReplacingMergeTree removes duplicates from the remaining race (two workers inserting the same event at
 * the same moment) at merge time.
 */
export class ChLogStore implements LogStore {
  readonly #ch: ClickHouseClient;
  constructor(ch: ClickHouseClient) {
    this.#ch = ch;
  }

  async insert(events: NormalizedEvent[]): Promise<number> {
    if (events.length === 0) return 0;
    const unique = new Map<string, NormalizedEvent>();
    for (const e of events) if (!unique.has(`${e.projectId}/${e.eventId}`)) unique.set(`${e.projectId}/${e.eventId}`, e);
    let fresh = [...unique.values()];
    const ts = fresh.map((e) => e.ts);
    const p = new Params();
    const existing = await rows<{ p: string; e: string }>(
      this.#ch,
      `SELECT toString(project_id) p, toString(event_id) e FROM logs
       WHERE organization_id IN ${p.add([...new Set(fresh.map((e) => e.organizationId))], 'Array(UUID)')}
         AND project_id IN ${p.add([...new Set(fresh.map((e) => e.projectId))], 'Array(UUID)')}
         AND ts >= ${p.time(Math.min(...ts))} AND ts <= ${p.time(Math.max(...ts))}
         AND event_id IN ${p.add(fresh.map((e) => e.eventId), 'Array(UUID)')}`,
      p,
    );
    if (existing.length) {
      const seen = new Set(existing.map((r) => `${r.p}/${r.e}`));
      fresh = fresh.filter((e) => !seen.has(`${e.projectId}/${e.eventId}`));
    }
    if (fresh.length === 0) return 0;
    const values = fresh.map((e) => {
      const data = e.data as { message?: unknown; logger?: unknown };
      const attrs = data.logger ? { ...e.attributes, logger: String(data.logger) } : e.attributes;
      return {
        organization_id: e.organizationId, project_id: e.projectId, application_id: e.applicationId, event_id: e.eventId,
        ts: chTime(e.ts), received_at: chTime(e.receivedAt), severity: e.severity ?? 3, service: e.service ?? '',
        environment: e.environment ?? '', release: e.release ?? '', host_id: e.hostId ?? '', container_id: e.containerId ?? '',
        session_id: e.sessionId ?? '', request_id: e.requestId ?? '', trace_id: e.traceId ?? '', span_id: e.spanId ?? '',
        message: String(data.message ?? ''), attributes: JSON.stringify(attrs ?? {}),
      };
    });
    const token = createHash('sha256').update(fresh.map((e) => `${e.projectId}/${e.eventId}`).sort().join(',')).digest('hex');
    await this.#ch.insert({ table: 'logs', values, format: 'JSONEachRow', clickhouse_settings: { insert_deduplication_token: token } });
    return fresh.length;
  }

  async query(q: LogQuery): Promise<Page<LogRecord>> {
    const limit = Math.min(Math.max(q.limit, 1), MAX_LIMIT);
    const p = new Params();
    let w = where(q, p);
    if (q.cursor) {
      const [ts, id] = decodeCursor(q.cursor, 2);
      w += ` AND (ts, event_id) < (${p.time(Date.parse(String(ts)))}, ${p.add(id, 'UUID')})`;
    }
    const r = await rows(this.#ch, `SELECT ${COLUMNS} FROM logs WHERE ${w} ORDER BY ts DESC, event_id DESC LIMIT ${limit + 1}`, p);
    const items = r.slice(0, limit).map(toRecord);
    const last = items[items.length - 1];
    return { items, nextCursor: r.length > limit && last ? encodeCursor([last.ts, last.eventId]) : null };
  }

  async tail(q: TailQuery, since: Date, limit: number): Promise<LogRecord[]> {
    const now = Date.now();
    const p = new Params();
    const w = `${where({ ...q, from: new Date(now - 15 * 60_000), to: new Date(now + 5 * 60_000) }, p)} AND received_at > ${p.time(since)}`;
    const r = await rows(this.#ch, `SELECT ${COLUMNS} FROM logs WHERE ${w} ORDER BY received_at, event_id LIMIT ${Math.min(Math.max(limit, 1), MAX_LIMIT)}`, p);
    return r.map(toRecord);
  }

  async histogram(q: Filter, buckets: number) {
    const span = Math.max(1, (q.to.getTime() - q.from.getTime()) / 1000);
    const bucketSeconds = NICE.find((s) => span / s <= Math.max(buckets, 1)) ?? 86400;
    const bucket = (col: string) => `intDiv(toUnixTimestamp(${col}), ${bucketSeconds}) * ${bucketSeconds}`;
    const parts: Promise<{ b: number; severity: number; n: number }[]>[] = [];
    const split = volumeOnly(q) && bucketSeconds % 300 === 0 ? splitSlots(q.from, q.to) : { slots: null, edges: [[q.from, q.to]] as [Date, Date][] };
    if (split.slots) {
      const p = new Params();
      parts.push(rows(this.#ch, `SELECT ${bucket('slot')} b, severity, sum(n) n FROM log_volume WHERE ${volumeWhere(q, split.slots[0], split.slots[1], p)} GROUP BY b, severity`, p));
    }
    for (const [from, to] of split.edges) {
      const p = new Params();
      parts.push(rows(this.#ch, `SELECT ${bucket('ts')} b, severity, count() n FROM logs WHERE ${where({ ...q, from, to }, p)} GROUP BY b, severity`, p));
    }
    const map = new Map<string, HistogramBucket>();
    for (const r of (await Promise.all(parts)).flat()) {
      const ts = iso(Number(r.b) * 1000);
      let bk = map.get(ts);
      if (!bk) map.set(ts, (bk = { ts, counts: {} }));
      bk.counts[Number(r.severity)] = (bk.counts[Number(r.severity)] ?? 0) + Number(r.n);
    }
    return { bucketSeconds, buckets: [...map.values()].sort((x, y) => x.ts.localeCompare(y.ts)) };
  }

  async count(q: Filter): Promise<number> {
    const p = new Params();
    const [r] = await rows<{ n: number }>(this.#ch, `SELECT count() n FROM logs WHERE ${where(q, p)}`, p);
    return Number(r?.n ?? 0);
  }

  async services(scope: TenantScope, from: Date, to: Date): Promise<string[]> {
    const { slots, edges } = splitSlots(from, to);
    const p = new Params();
    const org = p.add(scope.organizationId, 'UUID');
    const proj = p.add(scope.projectId, 'UUID');
    const sqls: string[] = [];
    if (slots) sqls.push(`SELECT service FROM log_volume WHERE organization_id = ${org} AND project_id = ${proj} AND slot >= toDateTime(${p.time(slots[0])}) AND slot < toDateTime(${p.time(slots[1])}) AND service != ''`);
    for (const [f, t] of edges) sqls.push(`SELECT service FROM logs WHERE organization_id = ${org} AND project_id = ${proj} AND ts >= ${p.time(f)} AND ts < ${p.time(t)} AND service != ''`);
    const r = await rows<{ service: string }>(this.#ch, `SELECT DISTINCT service FROM (${sqls.join(' UNION ALL ')}) ORDER BY service LIMIT 200`, p);
    return r.map((x) => x.service);
  }

  async severityCounts(organizationId: string, projectId: string | null, from: Date, to: Date) {
    const { slots, edges } = splitSlots(from, to);
    const out: Record<number, number> = {};
    const jobs: Promise<{ severity: number; n: number }[]>[] = [];
    if (slots) {
      const p = new Params();
      jobs.push(rows(this.#ch, `SELECT severity, sum(n) n FROM log_volume WHERE ${volumeWhere({ organizationId, projectId }, slots[0], slots[1], p)} GROUP BY severity`, p));
    }
    for (const [f, t] of edges) {
      const p = new Params();
      const proj = projectId ? ` AND project_id = ${p.add(projectId, 'UUID')}` : '';
      jobs.push(rows(this.#ch, `SELECT severity, count() n FROM logs WHERE organization_id = ${p.add(organizationId, 'UUID')}${proj} AND ts >= ${p.time(f)} AND ts < ${p.time(t)} GROUP BY severity`, p));
    }
    for (const r of (await Promise.all(jobs)).flat()) out[Number(r.severity)] = (out[Number(r.severity)] ?? 0) + Number(r.n);
    return out;
  }
}
