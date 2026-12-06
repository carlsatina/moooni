import type pg from 'pg';
import { decodeCursor, encodeCursor, uuidv7 } from '@moooni/shared';
import type { TenantScope } from '../types.ts';
import type { ErrorEventRecord, GroupedErrorEvent, Issue, IssueActivity, IssueListQuery, IssueStatus, IssueStore, SessionError } from '../issue-types.ts';

const HOUR = 3_600_000;
const ISSUE_COLS = `id, project_id, fingerprint, title, culprit, exception_type, level, status, grouping, first_seen, last_seen,
  times_seen, first_release, last_release, environments, resolved_at, regressed_at, assignee_id`;
const EVENT_COLS = `event_id, issue_id, ts, level, application_id, environment, release, service, host_id, session_id, request_id,
  trace_id, span_id, user_id, title, data, attributes`;

const iso = (d: Date | null) => (d ? d.toISOString() : null);
function toIssue(r: Record<string, unknown>): Issue {
  return {
    id: r.id as string,
    projectId: r.project_id as string,
    fingerprint: r.fingerprint as string,
    title: r.title as string,
    culprit: r.culprit as string | null,
    exceptionType: r.exception_type as string,
    level: r.level as string,
    status: r.status as IssueStatus,
    grouping: r.grouping as string,
    firstSeen: iso(r.first_seen as Date)!,
    lastSeen: iso(r.last_seen as Date)!,
    timesSeen: Number(r.times_seen),
    firstRelease: r.first_release as string | null,
    lastRelease: r.last_release as string | null,
    environments: r.environments as string[],
    resolvedAt: iso(r.resolved_at as Date | null),
    regressedAt: iso(r.regressed_at as Date | null),
    assigneeId: r.assignee_id as string | null,
  };
}
function toEvent(r: Record<string, unknown>): ErrorEventRecord {
  return {
    eventId: r.event_id as string,
    issueId: r.issue_id as string,
    ts: iso(r.ts as Date)!,
    level: r.level as string,
    applicationId: r.application_id as string | null,
    environment: r.environment as string | null,
    release: r.release as string | null,
    service: r.service as string | null,
    hostId: r.host_id as string | null,
    sessionId: r.session_id as string | null,
    requestId: r.request_id as string | null,
    traceId: r.trace_id as string | null,
    spanId: r.span_id as string | null,
    userId: r.user_id as string | null,
    title: r.title as string,
    data: r.data as Record<string, unknown>,
    attributes: r.attributes as Record<string, unknown>,
  };
}
const toActivity = (r: Record<string, unknown>): IssueActivity => ({
  id: r.id as string,
  ts: iso(r.ts as Date)!,
  userId: r.user_id as string | null,
  kind: r.kind as IssueActivity['kind'],
  data: r.data as Record<string, unknown>,
});

const dupKey = (g: GroupedErrorEvent) => `${g.event.projectId}/${g.event.eventId}/${g.event.ts}`;

export interface PgIssueStoreOptions {
  /**
   * 'pg' (default): occurrences are stored in telemetry.error_events. 'claims': only their ids are claimed in
   * telemetry.error_event_ids (the occurrences live in ClickHouse, see ChIssueStore); counters work the same way.
   */
  events?: 'pg' | 'claims';
}

export class PgIssueStore implements IssueStore {
  readonly #pool: pg.Pool;
  readonly #claims: boolean;
  constructor(pool: pg.Pool, opts: PgIssueStoreOptions = {}) {
    this.#pool = pool;
    this.#claims = opts.events === 'claims';
  }

  async record(events: GroupedErrorEvent[]) {
    const { stored, newIssues, regressed } = await this.recordWithIssueIds(events);
    return { stored, newIssues, regressed };
  }

  /** record(), plus the issue id of every (project|fingerprint) in the batch (ChIssueStore writes occurrences with it). */
  async recordWithIssueIds(
    all: GroupedErrorEvent[],
  ): Promise<{ stored: number; newIssues: string[]; regressed: string[]; issueIds: Map<string, string>; duplicates: Set<string> }> {
    if (all.length === 0) return { stored: 0, newIssues: [], regressed: [], issueIds: new Map(), duplicates: new Set() };
    // An event id seen again with another timestamp is the same occurrence (ADR 0041: an OpenTelemetry exception arrives
    // as a span event and as a log record, a few milliseconds apart). Duplicates are keyed "project/event/ts".
    const duplicates = new Set<string>();
    const firstById = new Map<string, GroupedErrorEvent>();
    for (const g of all) {
      const id = `${g.event.projectId}/${g.event.eventId}`;
      const prev = firstById.get(id);
      if (!prev) firstById.set(id, g);
      else if (prev.event.ts !== g.event.ts) duplicates.add(dupKey(g));
    }
    let events = all.filter((g) => !duplicates.has(dupKey(g)));
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      // 1. Ensure one issue per (project, fingerprint). Sorted to keep lock order stable across workers.
      const groups = new Map<string, GroupedErrorEvent>();
      for (const e of events) {
        const k = `${e.event.projectId}|${e.fingerprint}`;
        const prev = groups.get(k);
        if (!prev || e.event.ts < prev.event.ts) groups.set(k, e);
      }
      const keys = [...groups.keys()].sort();
      const firsts = keys.map((k) => groups.get(k)!);
      const created = await client.query<{ id: string; project_id: string; fingerprint: string }>(
        `INSERT INTO telemetry.issues (id, organization_id, project_id, fingerprint, title, culprit, exception_type, level, grouping,
           first_seen, last_seen, first_release)
         SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[],
           $10::timestamptz[], $10::timestamptz[], $11::text[])
         ON CONFLICT (project_id, fingerprint) DO NOTHING
         RETURNING id, project_id, fingerprint`,
        [
          firsts.map(() => uuidv7()),
          firsts.map((g) => g.event.organizationId),
          firsts.map((g) => g.event.projectId),
          firsts.map((g) => g.fingerprint),
          firsts.map((g) => g.title),
          firsts.map((g) => g.culprit),
          firsts.map((g) => g.exceptionType),
          firsts.map((g) => g.level),
          firsts.map((g) => g.grouping),
          firsts.map((g) => new Date(g.event.ts).toISOString()),
          firsts.map((g) => g.event.release),
        ],
      );
      const { rows: issues } = await client.query<{ id: string; project_id: string; fingerprint: string }>(
        `SELECT i.id, i.project_id, i.fingerprint FROM telemetry.issues i
         JOIN unnest($1::uuid[], $2::text[]) AS k(project_id, fingerprint) USING (project_id, fingerprint)
         ORDER BY i.id FOR UPDATE`,
        [firsts.map((g) => g.event.projectId), firsts.map((g) => g.fingerprint)],
      );
      const issueId = new Map(issues.map((i) => [`${i.project_id}|${i.fingerprint}`, i.id]));

      // Already stored under another timestamp (within a day)? Checked after the issue rows are locked, so a concurrent
      // batch with the same occurrence (same fingerprint) has committed by now. Exact retries (same timestamp) are
      // left to the unique index below, so a ClickHouse retry after a failed insert still writes its rows.
      const { rows: seen } = await client.query<{ p: string; e: string; t: Date }>(
        `SELECT DISTINCT k.p, k.e, k.t FROM unnest($1::uuid[], $2::uuid[], $3::timestamptz[]) AS k(p, e, t)
         JOIN ${this.#claims ? 'telemetry.error_event_ids' : 'telemetry.error_events'} x
           ON x.project_id = k.p AND x.event_id = k.e AND x.ts BETWEEN k.t - interval '1 day' AND k.t + interval '1 day' AND x.ts <> k.t`,
        [events.map((g) => g.event.projectId), events.map((g) => g.event.eventId), events.map((g) => new Date(g.event.ts).toISOString())],
      );
      for (const r of seen) duplicates.add(`${r.p}/${r.e}/${r.t.getTime()}`);
      events = events.filter((g) => !duplicates.has(dupKey(g)));

      // 2. Store occurrences; duplicates (retries) are skipped and do not count.
      const cols: unknown[][] = Array.from({ length: 21 }, () => []);
      for (const g of events) {
        const e = g.event;
        const row = [
          e.organizationId, e.projectId, e.applicationId, issueId.get(`${e.projectId}|${g.fingerprint}`), e.eventId,
          new Date(e.ts).toISOString(), new Date(e.receivedAt).toISOString(), g.level, e.environment, e.release, e.service,
          e.hostId, e.sessionId, e.requestId, e.traceId, e.spanId, g.userId, g.title, JSON.stringify(e.data), JSON.stringify(e.attributes),
          null,
        ];
        row.forEach((v, i) => cols[i]!.push(v));
      }
      const unnest = `unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::uuid[], $6::timestamptz[], $7::timestamptz[], $8::text[],
           $9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[], $15::text[], $16::text[], $17::text[], $18::text[],
           $19::text[], $20::text[]) AS t(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16, a17, a18, a19, a20)`;
      const { rows: inserted } = await client.query<{ issue_id: string; ts: Date; release: string | null; environment: string | null }>(
        this.#claims
          ? `WITH t AS (SELECT DISTINCT ON (a2, a5) * FROM ${unnest}),
             ins AS (INSERT INTO telemetry.error_event_ids (organization_id, project_id, event_id, ts) SELECT a1, a2, a5, a6 FROM t
                     ON CONFLICT DO NOTHING RETURNING project_id, event_id)
             SELECT t.a4 AS issue_id, t.a6 AS ts, t.a10 AS release, t.a9 AS environment FROM t JOIN ins ON ins.project_id = t.a2 AND ins.event_id = t.a5`
          : `INSERT INTO telemetry.error_events (organization_id, project_id, application_id, issue_id, event_id, ts, received_at, level,
           environment, release, service, host_id, session_id, request_id, trace_id, span_id, user_id, title, data, attributes)
         SELECT a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16, a17, a18, a19::jsonb, a20::jsonb
         FROM ${unnest}
         ON CONFLICT DO NOTHING
         RETURNING issue_id, ts, release, environment`,
        cols.slice(0, 20),
      );

      // 3. Counters, regression detection, hourly counts, timeline.
      const per = new Map<string, { n: number; min: Date; max: Date; maxRelease: string | null; envs: Set<string>; hours: Map<number, number> }>();
      for (const r of inserted) {
        let a = per.get(r.issue_id);
        if (!a) per.set(r.issue_id, (a = { n: 0, min: r.ts, max: r.ts, maxRelease: r.release, envs: new Set(), hours: new Map() }));
        a.n++;
        if (r.ts < a.min) a.min = r.ts;
        if (r.ts >= a.max) {
          a.max = r.ts;
          a.maxRelease = r.release ?? a.maxRelease;
        }
        if (r.environment) a.envs.add(r.environment);
        const h = Math.floor(r.ts.getTime() / HOUR) * HOUR;
        a.hours.set(h, (a.hours.get(h) ?? 0) + 1);
      }
      const regressed: string[] = [];
      for (const [id, a] of [...per].sort(([x], [y]) => x.localeCompare(y))) {
        const { rows } = await client.query<{ regressed: boolean; release: string | null }>(
          `WITH prev AS (SELECT status, resolved_at FROM telemetry.issues WHERE id = $1)
           UPDATE telemetry.issues i SET
             times_seen = i.times_seen + $2,
             first_seen = least(i.first_seen, $3),
             last_seen = greatest(i.last_seen, $4),
             last_release = CASE WHEN $4 >= i.last_seen THEN coalesce($5, i.last_release) ELSE i.last_release END,
             first_release = coalesce(i.first_release, $5),
             environments = ARRAY(SELECT DISTINCT unnest(i.environments || $6::text[]) ORDER BY 1),
             status = CASE WHEN i.status = 'resolved' AND $4 > i.resolved_at THEN 'unresolved' ELSE i.status END,
             regressed_at = CASE WHEN i.status = 'resolved' AND $4 > i.resolved_at THEN now() ELSE i.regressed_at END,
             resolved_at = CASE WHEN i.status = 'resolved' AND $4 > i.resolved_at THEN NULL ELSE i.resolved_at END
           FROM prev WHERE i.id = $1
           RETURNING (prev.status = 'resolved' AND i.status = 'unresolved') AS regressed, i.last_release AS release`,
          [id, a.n, a.min, a.max, a.maxRelease, [...a.envs]],
        );
        if (rows[0]?.regressed) {
          regressed.push(id);
          await client.query(`INSERT INTO telemetry.issue_activity (id, issue_id, kind, data) VALUES ($1, $2, 'regressed', $3)`, [
            uuidv7(), id, JSON.stringify({ release: rows[0].release }),
          ]);
        }
        const hours = [...a.hours];
        await client.query(
          `INSERT INTO telemetry.issue_hourly (issue_id, hour, count)
           SELECT $1, h, c FROM unnest($2::timestamptz[], $3::bigint[]) AS t(h, c)
           ON CONFLICT (issue_id, hour) DO UPDATE SET count = telemetry.issue_hourly.count + excluded.count`,
          [id, hours.map(([h]) => new Date(h).toISOString()), hours.map(([, c]) => c)],
        );
      }
      const newIssues = created.rows.map((r) => r.id).filter((id) => per.has(id));
      for (const id of newIssues)
        await client.query(`INSERT INTO telemetry.issue_activity (id, issue_id, kind, ts) SELECT $1, $2, 'first_seen', first_seen FROM telemetry.issues WHERE id = $2`, [uuidv7(), id]);
      await client.query('COMMIT');
      return { stored: inserted.length, newIssues, regressed, issueIds: issueId, duplicates };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async list(q: IssueListQuery) {
    const p: unknown[] = [q.organizationId, q.projectId];
    const add = (v: unknown) => `$${p.push(v)}`;
    const where = ['i.organization_id = $1', 'i.project_id = $2'];
    if (q.status) where.push(`i.status = ${add(q.status)}`);
    if (q.environment) where.push(`${add(q.environment)} = ANY (i.environments)`);
    if (q.assigneeId === null) where.push('i.assignee_id IS NULL');
    else if (q.assigneeId) where.push(`i.assignee_id = ${add(q.assigneeId)}`);
    if (q.since) where.push(`i.last_seen >= ${add(q.since)}`);
    if (q.search) where.push(`to_tsvector('simple', i.title || ' ' || coalesce(i.culprit, '')) @@ plainto_tsquery('simple', ${add(q.search)})`);
    const sortCol = { last_seen: 'i.last_seen', first_seen: 'i.first_seen', events: 'i.times_seen' }[q.sort];
    if (q.cursor) {
      const [k, id] = decodeCursor(q.cursor, 2);
      const key = q.sort === 'events' ? add(Number(k)) : `${add(String(k))}::timestamptz`;
      where.push(`(${sortCol}, i.id) < (${key}, ${add(String(id))}::uuid)`);
    }
    const limit = Math.min(Math.max(q.limit, 1), 100);
    const since24 = new Date(Math.floor(Date.now() / HOUR) * HOUR - 23 * HOUR);
    const { rows } = await this.#pool.query(
      `SELECT ${ISSUE_COLS.split(',').map((c) => `i.${c.trim()}`).join(', ')},
         (SELECT coalesce(array_agg(coalesce(h.count, 0) ORDER BY g.hour), '{}')
            FROM generate_series(${add(since24)}::timestamptz, ${add(since24)}::timestamptz + interval '23 hours', interval '1 hour') AS g(hour)
            LEFT JOIN telemetry.issue_hourly h ON h.issue_id = i.id AND h.hour = g.hour) AS hourly
       FROM telemetry.issues i WHERE ${where.join(' AND ')}
       ORDER BY ${sortCol} DESC, i.id DESC LIMIT ${limit + 1}`,
      p,
    );
    const items = rows.slice(0, limit).map((r) => ({ ...toIssue(r), hourly: (r.hourly as string[]).map(Number) }));
    const last = items[items.length - 1];
    const nextCursor =
      rows.length > limit && last
        ? encodeCursor([q.sort === 'events' ? last.timesSeen : q.sort === 'first_seen' ? last.firstSeen : last.lastSeen, last.id])
        : null;
    return { items, nextCursor };
  }

  async get(scope: TenantScope, issueId: string) {
    const { rows } = await this.#pool.query(
      `SELECT ${ISSUE_COLS} FROM telemetry.issues WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
      [scope.organizationId, scope.projectId, issueId],
    );
    return rows[0] ? toIssue(rows[0]) : null;
  }

  async findProject(issueId: string) {
    const { rows } = await this.#pool.query(`SELECT organization_id, project_id FROM telemetry.issues WHERE id = $1`, [issueId]);
    return rows[0] ? { organizationId: rows[0].organization_id as string, projectId: rows[0].project_id as string } : null;
  }

  async stats(scope: TenantScope, issueId: string, from: Date) {
    const own = `EXISTS (SELECT 1 FROM telemetry.issues WHERE id = $1 AND organization_id = $2 AND project_id = $3)`;
    const args = [issueId, scope.organizationId, scope.projectId];
    const [series, users, releases, envs] = await Promise.all([
      this.#pool.query(`SELECT hour, count FROM telemetry.issue_hourly WHERE issue_id = $1 AND hour >= $4 AND ${own} ORDER BY hour`, [...args, from]),
      this.#pool.query(
        `SELECT count(DISTINCT user_id)::int n, count(DISTINCT session_id)::int s FROM telemetry.error_events WHERE issue_id = $1 AND project_id = $3 AND ${own}`,
        args,
      ),
      this.#pool.query(
        `SELECT release, count(*)::int n FROM telemetry.error_events WHERE issue_id = $1 AND project_id = $3 AND release IS NOT NULL AND ${own}
         GROUP BY 1 ORDER BY 2 DESC LIMIT 10`,
        args,
      ),
      this.#pool.query(
        `SELECT environment, count(*)::int n FROM telemetry.error_events WHERE issue_id = $1 AND project_id = $3 AND environment IS NOT NULL AND ${own}
         GROUP BY 1 ORDER BY 2 DESC LIMIT 10`,
        args,
      ),
    ]);
    return {
      series: series.rows.map((r) => ({ ts: (r.hour as Date).toISOString(), count: Number(r.count) })),
      users: users.rows[0]?.n ?? 0,
      sessions: users.rows[0]?.s ?? 0,
      releases: releases.rows.map((r) => ({ release: r.release as string, count: r.n as number })),
      environments: envs.rows.map((r) => ({ environment: r.environment as string, count: r.n as number })),
    };
  }

  async events(scope: TenantScope, issueId: string, cursor: string | undefined, limit: number) {
    const p: unknown[] = [scope.organizationId, scope.projectId, issueId];
    let keyset = '';
    if (cursor) {
      const [ts, id] = decodeCursor(cursor, 2);
      p.push(String(ts), String(id));
      keyset = `AND (ts, event_id) < ($4::timestamptz, $5::uuid)`;
    }
    const lim = Math.min(Math.max(limit, 1), 100);
    const { rows } = await this.#pool.query(
      `SELECT ${EVENT_COLS} FROM telemetry.error_events
       WHERE organization_id = $1 AND project_id = $2 AND issue_id = $3 ${keyset}
       ORDER BY ts DESC, event_id DESC LIMIT ${lim + 1}`,
      p,
    );
    const items = rows.slice(0, lim).map(toEvent);
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > lim && last ? encodeCursor([last.ts, last.eventId]) : null };
  }

  async event(scope: TenantScope, issueId: string, eventId: string) {
    const { rows } = await this.#pool.query(
      `SELECT ${EVENT_COLS} FROM telemetry.error_events WHERE organization_id = $1 AND project_id = $2 AND issue_id = $3 AND event_id = $4 LIMIT 1`,
      [scope.organizationId, scope.projectId, issueId, eventId],
    );
    return rows[0] ? toEvent(rows[0]) : null;
  }

  async update(scope: TenantScope, issueId: string, actorId: string | null, patch: { status?: IssueStatus; assigneeId?: string | null }) {
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: before } = await client.query(
        `SELECT status, assignee_id FROM telemetry.issues WHERE organization_id = $1 AND project_id = $2 AND id = $3 FOR UPDATE`,
        [scope.organizationId, scope.projectId, issueId],
      );
      if (!before[0]) {
        await client.query('ROLLBACK');
        return null;
      }
      if (patch.status && patch.status !== before[0].status) {
        await client.query(
          `UPDATE telemetry.issues SET status = $2, resolved_at = CASE WHEN $2 = 'resolved' THEN now() ELSE NULL END WHERE id = $1`,
          [issueId, patch.status],
        );
        await client.query(`INSERT INTO telemetry.issue_activity (id, issue_id, user_id, kind, data) VALUES ($1, $2, $3, 'status', $4)`, [
          uuidv7(), issueId, actorId, JSON.stringify({ from: before[0].status, to: patch.status }),
        ]);
      }
      if (patch.assigneeId !== undefined && patch.assigneeId !== before[0].assignee_id) {
        await client.query(`UPDATE telemetry.issues SET assignee_id = $2 WHERE id = $1`, [issueId, patch.assigneeId]);
        await client.query(`INSERT INTO telemetry.issue_activity (id, issue_id, user_id, kind, data) VALUES ($1, $2, $3, 'assigned', $4)`, [
          uuidv7(), issueId, actorId, JSON.stringify({ assigneeId: patch.assigneeId }),
        ]);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    return this.get(scope, issueId);
  }

  async comment(scope: TenantScope, issueId: string, actorId: string, text: string) {
    const { rows } = await this.#pool.query(
      `INSERT INTO telemetry.issue_activity (id, issue_id, user_id, kind, data)
       SELECT $4, id, $5, 'comment', $6 FROM telemetry.issues WHERE organization_id = $1 AND project_id = $2 AND id = $3
       RETURNING id, ts, user_id, kind, data`,
      [scope.organizationId, scope.projectId, issueId, uuidv7(), actorId, JSON.stringify({ text })],
    );
    return toActivity(rows[0]!);
  }

  async activity(scope: TenantScope, issueId: string) {
    const { rows } = await this.#pool.query(
      `SELECT a.id, a.ts, a.user_id, a.kind, a.data FROM telemetry.issue_activity a
       JOIN telemetry.issues i ON i.id = a.issue_id
       WHERE i.organization_id = $1 AND i.project_id = $2 AND a.issue_id = $3 ORDER BY a.ts, a.id LIMIT 500`,
      [scope.organizationId, scope.projectId, issueId],
    );
    return rows.map(toActivity);
  }

  async newOrRegressed(projectIds: string[], since: Date, includeRegressions: boolean) {
    if (!projectIds.length) return [];
    const { rows } = await this.#pool.query(
      `SELECT id, project_id, title, level, (first_seen < $2) AS regressed FROM telemetry.issues
       WHERE project_id = ANY($1) AND status = 'unresolved' AND (first_seen >= $2 OR ($3 AND regressed_at >= $2))
       ORDER BY last_seen DESC LIMIT 500`,
      [projectIds, since, includeRegressions],
    );
    return rows.map((r) => ({ id: r.id as string, projectId: r.project_id as string, title: r.title as string, level: r.level as string, regressed: r.regressed as boolean }));
  }

  async statuses(issueIds: string[]) {
    if (!issueIds.length) return new Map<string, string>();
    const { rows } = await this.#pool.query(`SELECT id, status FROM telemetry.issues WHERE id = ANY($1::uuid[])`, [issueIds]);
    return new Map(rows.map((r) => [r.id as string, r.status as string]));
  }

  async errorCounts(projectIds: string[], from: Date, to: Date) {
    if (!projectIds.length) return new Map<string, number>();
    const { rows } = await this.#pool.query(
      `SELECT project_id, count(*)::bigint n FROM telemetry.error_events WHERE project_id = ANY($1) AND ts >= $2 AND ts < $3 GROUP BY project_id`,
      [projectIds, from, to],
    );
    return new Map(rows.map((r) => [r.project_id as string, Number(r.n)]));
  }

  async sessionErrors(scope: TenantScope, sessionId: string, from: Date, to: Date): Promise<SessionError[]> {
    if (this.#claims) return []; // occurrences live in ClickHouse (ChIssueStore)
    const { rows } = await this.#pool.query(
      `SELECT event_id, issue_id, ts, title, level FROM telemetry.error_events
       WHERE organization_id = $1 AND project_id = $2 AND session_id = $3 AND ts >= $4 AND ts < $5 ORDER BY ts LIMIT 100`,
      [scope.organizationId, scope.projectId, sessionId, from, to],
    );
    return rows.map((r) => ({ eventId: r.event_id, issueId: r.issue_id, ts: (r.ts as Date).toISOString(), title: r.title, level: r.level }));
  }

  async issueSessions(scope: TenantScope, issueId: string, limit: number) {
    if (this.#claims) return [];
    const { rows } = await this.#pool.query(
      `SELECT session_id, max(ts) last_ts FROM telemetry.error_events
       WHERE organization_id = $1 AND project_id = $2 AND issue_id = $3 AND session_id IS NOT NULL
       GROUP BY session_id ORDER BY last_ts DESC LIMIT $4`,
      [scope.organizationId, scope.projectId, issueId, limit],
    );
    return rows.map((r) => ({ sessionId: r.session_id as string, lastTs: r.last_ts as Date }));
  }

  async countSince(organizationId: string, since: Date) {
    const { rows } = await this.#pool.query(
      `SELECT count(*)::bigint n FROM telemetry.error_events WHERE organization_id = $1 AND ts >= $2`,
      [organizationId, since],
    );
    return Number(rows[0]?.n ?? 0);
  }
}
