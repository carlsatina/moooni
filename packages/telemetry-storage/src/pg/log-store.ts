import type pg from 'pg';
import { decodeCursor, encodeCursor } from '@moooni/shared';
import type { NormalizedEvent } from '@moooni/telemetry-schema';
import type { HistogramBucket, LogQuery, LogRecord, LogStore, Page, TailQuery, TenantScope } from '../types.ts';

const MAX_LIMIT = 500;
/** How long a full-text search may walk the time index before switching to the GIN index. */
const SEARCH_WALK_BUDGET_MS = 250;
/** A lexeme in at least this share of rows is "common": walking the time index finds 100 matches quickly. */
const COMMON_LEXEME_FREQ = 0.002;

/** Build the shared WHERE clause. All values are bound parameters. */
function where(q: Omit<LogQuery, 'cursor' | 'limit'>, params: unknown[]): string {
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  const c = [
    `organization_id = ${p(q.organizationId)}`,
    `project_id = ${p(q.projectId)}`,
    `ts >= ${p(q.from)}`,
    `ts < ${p(q.to)}`,
  ];
  if (q.minSeverity) c.push(`severity >= ${p(q.minSeverity)}`);
  if (q.severities?.length) c.push(`severity = ANY(${p(q.severities)}::smallint[])`);
  if (q.services?.length) c.push(`service = ANY(${p(q.services)}::text[])`);
  if (q.environment) c.push(`environment = ${p(q.environment)}`);
  if (q.applicationId) c.push(`application_id = ${p(q.applicationId)}`);
  if (q.hostId) c.push(`host_id = ${p(q.hostId)}`);
  if (q.containerId) c.push(`container_id = ${p(q.containerId)}`);
  if (q.traceId) c.push(`trace_id = ${p(q.traceId)}`);
  if (q.requestId) c.push(`request_id = ${p(q.requestId)}`);
  if (q.search?.trim())
    c.push(`to_tsvector('simple', message) @@ plainto_tsquery('simple', ${p(q.search.trim())})`);
  if (q.attributes)
    for (const [k, v] of Object.entries(q.attributes)) c.push(`attributes ->> ${p(k)} = ${p(v)}`);
  return c.join(' AND ');
}

const COLUMNS = `event_id, ts, received_at, severity, application_id, service, environment, release, host_id, container_id,
  session_id, request_id, trace_id, span_id, message, attributes`;

function toRecord(r: Record<string, unknown>): LogRecord {
  return {
    eventId: r.event_id as string,
    ts: (r.ts as Date).toISOString(),
    receivedAt: (r.received_at as Date).toISOString(),
    severity: r.severity as number,
    applicationId: r.application_id as string | null,
    service: r.service as string | null,
    environment: r.environment as string | null,
    release: r.release as string | null,
    hostId: r.host_id as string | null,
    containerId: r.container_id as string | null,
    sessionId: r.session_id as string | null,
    requestId: r.request_id as string | null,
    traceId: r.trace_id as string | null,
    spanId: r.span_id as string | null,
    message: r.message as string,
    attributes: r.attributes as Record<string, unknown>,
  };
}

export class PgLogStore implements LogStore {
  readonly #pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async insert(events: NormalizedEvent[]): Promise<number> {
    if (events.length === 0) return 0;
    const cols: unknown[][] = Array.from({ length: 18 }, () => []);
    for (const e of events) {
      const data = e.data as { message?: unknown; logger?: unknown };
      const attrs = data.logger ? { ...e.attributes, logger: String(data.logger) } : e.attributes;
      const row = [
        e.organizationId,
        e.projectId,
        e.applicationId,
        e.eventId,
        new Date(e.ts).toISOString(),
        new Date(e.receivedAt).toISOString(),
        e.severity ?? 3,
        e.service,
        e.environment,
        e.release,
        e.hostId,
        e.containerId,
        e.sessionId,
        e.requestId,
        e.traceId,
        e.spanId,
        String(data.message ?? ''),
        JSON.stringify(attrs),
      ];
      row.forEach((v, i) => cols[i]!.push(v));
    }
    const res = await this.#pool.query(
      `INSERT INTO telemetry.logs (organization_id, project_id, application_id, event_id, ts, received_at, severity,
         service, environment, release, host_id, container_id, session_id, request_id, trace_id, span_id, message, attributes)
       SELECT a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16, a17, a18::jsonb
       FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::timestamptz[], $6::timestamptz[], $7::smallint[],
         $8::text[], $9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[], $15::text[], $16::text[],
         $17::text[], $18::text[])
         AS t(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16, a17, a18)
       ON CONFLICT DO NOTHING`,
      cols,
    );
    return res.rowCount ?? 0;
  }

  async query(q: LogQuery): Promise<Page<LogRecord>> {
    const limit = Math.min(Math.max(q.limit, 1), MAX_LIMIT);
    const params: unknown[] = [];
    let w = where(q, params);
    if (q.cursor) {
      const [ts, id] = decodeCursor(q.cursor, 2);
      params.push(ts, id);
      w += ` AND (ts, event_id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
    }
    params.push(limit + 1);
    const sql = (order: string) =>
      `SELECT ${COLUMNS} FROM telemetry.logs WHERE ${w} ORDER BY ${order} LIMIT $${params.length}`;
    let rows: Record<string, unknown>[];
    if (!q.search?.trim()) {
      ({ rows } = await this.#pool.query(sql('ts DESC, event_id DESC'), params));
    } else {
      // Full-text: PostgreSQL estimates any lexeme outside its most-common list at ~0.5 % of rows, so it walks the
      // time index and evaluates to_tsvector() row by row: fast for common words, very slow for rare ones.
      // Try that plan under a short budget; if it doesn't finish, the term is rare: order by an expression the time
      // index can't provide, which makes the planner use the GIN index (few matches) and sort them.
      rows = await this.#searchAdaptive(sql, params, q.search.trim());
    }
    const items: LogRecord[] = rows.slice(0, limit).map(toRecord);
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > limit && last ? encodeCursor([last.ts, last.eventId]) : null };
  }

  async #searchAdaptive(sql: (order: string) => string, params: unknown[], search: string): Promise<Record<string, unknown>[]> {
    const ginOrder = `ts + interval '0 seconds' DESC, event_id DESC`;
    // Rare term (not among the most common lexemes of recent partitions): go straight to the GIN index.
    if (!(await this.#allCommon(search))) return (await this.#pool.query(sql(ginOrder), params)).rows;
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL statement_timeout = ${SEARCH_WALK_BUDGET_MS}`);
      try {
        const { rows } = await client.query(sql('ts DESC, event_id DESC'), params);
        await client.query('COMMIT');
        return rows;
      } catch (err) {
        await client.query('ROLLBACK');
        if ((err as { code?: string }).code !== '57014') throw err; // query_canceled: our budget ran out
      }
      const { rows } = await client.query(sql(ginOrder), params);
      return rows;
    } finally {
      client.release();
    }
  }

  /** Lexeme → frequency from the statistics of the two newest log partitions' full-text index (refreshed every 10 min). */
  #common: { at: number; freq: Map<string, number> } | null = null;

  async #allCommon(search: string): Promise<boolean> {
    if (!this.#common || Date.now() - this.#common.at > 10 * 60_000) {
      const { rows } = await this.#pool.query<{ e: string; f: number }>(
        `SELECT u.e, max(u.f) AS f
         FROM (SELECT most_common_elems, most_common_elem_freqs FROM pg_stats
               WHERE schemaname = 'telemetry' AND tablename LIKE 'logs\\_%\\_to\\_tsvector\\_idx' ESCAPE '\\'
               ORDER BY tablename DESC LIMIT 2) s,
              unnest(s.most_common_elems::text::text[], s.most_common_elem_freqs) AS u(e, f)
         WHERE u.e IS NOT NULL GROUP BY u.e`,
      );
      this.#common = { at: Date.now(), freq: new Map(rows.map((r) => [r.e, Number(r.f)])) };
    }
    const { rows } = await this.#pool.query<{ l: string[] }>(`SELECT tsvector_to_array(to_tsvector('simple', $1)) AS l`, [search]);
    const lexemes = rows[0]?.l ?? [];
    return lexemes.length > 0 && lexemes.every((l) => (this.#common!.freq.get(l) ?? 0) >= COMMON_LEXEME_FREQ);
  }

  async tail(q: TailQuery, since: Date, limit: number): Promise<LogRecord[]> {
    // Arrival order (received_at), so late-timestamped events still show up. Event time is bounded to the last
    // 15 minutes to keep the scan on the newest partition and index range.
    const now = Date.now();
    const params: unknown[] = [];
    let w = where({ ...q, from: new Date(now - 15 * 60_000), to: new Date(now + 5 * 60_000) }, params);
    params.push(since);
    w += ` AND received_at > $${params.length}`;
    params.push(Math.min(Math.max(limit, 1), MAX_LIMIT));
    const { rows } = await this.#pool.query(
      `SELECT ${COLUMNS} FROM telemetry.logs WHERE ${w} ORDER BY received_at, event_id LIMIT $${params.length}`,
      params,
    );
    return rows.map(toRecord);
  }

  async histogram(q: Omit<LogQuery, 'cursor' | 'limit'>, buckets: number) {
    const span = Math.max(1, (q.to.getTime() - q.from.getTime()) / 1000);
    const nice = [1, 5, 10, 30, 60, 300, 600, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86400];
    const bucketSeconds = nice.find((s) => span / s <= Math.max(buckets, 1)) ?? 86400;
    const params: unknown[] = [bucketSeconds];
    const w = where(q, params);
    const { rows } = await this.#pool.query(
      `SELECT to_timestamp(floor(extract(epoch FROM ts) / $1) * $1) AS bucket, severity, count(*)::int AS n
       FROM telemetry.logs WHERE ${w}
       GROUP BY 1, 2 ORDER BY 1`,
      params,
    );
    const map = new Map<string, HistogramBucket>();
    for (const r of rows) {
      const ts = (r.bucket as Date).toISOString();
      let b = map.get(ts);
      if (!b) map.set(ts, (b = { ts, counts: {} }));
      b.counts[r.severity as number] = r.n as number;
    }
    return { bucketSeconds, buckets: [...map.values()] };
  }

  async services(scope: TenantScope, from: Date, to: Date): Promise<string[]> {
    const { rows } = await this.#pool.query(
      `SELECT DISTINCT service FROM telemetry.logs
       WHERE organization_id = $1 AND project_id = $2 AND ts >= $3 AND ts < $4 AND service IS NOT NULL
       ORDER BY service LIMIT 200`,
      [scope.organizationId, scope.projectId, from, to],
    );
    return rows.map((r) => r.service as string);
  }

  async severityCounts(organizationId: string, projectId: string | null, from: Date, to: Date) {
    const { rows } = await this.#pool.query(
      `SELECT severity, count(*)::bigint AS n FROM telemetry.logs
       WHERE organization_id = $1 AND ($2::uuid IS NULL OR project_id = $2) AND ts >= $3 AND ts < $4
       GROUP BY severity`,
      [organizationId, projectId, from, to],
    );
    return Object.fromEntries(rows.map((r) => [r.severity as number, Number(r.n)]));
  }
}
