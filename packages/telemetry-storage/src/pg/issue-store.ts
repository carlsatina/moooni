import type pg from 'pg';
import { decodeCursor, encodeCursor, uuidv7 } from '@moooni/shared';
import type { TenantScope } from '../types.ts';
import { toIssueTags, type TagFilter, type ErrorEventRecord, type GroupedErrorEvent, type Issue, type IssueActivity, type IssueListQuery, type IssueStatusPatch, type IssueStore, type SessionError, type StoredIssueStatus } from '../issue-types.ts';

const HOUR = 3_600_000;
const ISSUE_COLS = `id, project_id, fingerprint, title, culprit, exception_type, level, status, grouping, first_seen, last_seen,
  times_seen, first_release, last_release, environments, resolved_at, regressed_at, assignee_id, resolved_releases, ignore_until,
  ignore_until_count, merged_into`;
/** The issue and the issues merged into it (ADR 0043); `$n` is the issue id. */
const withMerged = (n: number) => `(SELECT id FROM telemetry.issues WHERE id = $${n} OR merged_into = $${n})`;
const EVENT_COLS = `event_id, issue_id, ts, level, application_id, environment, release, service, host_id, session_id, request_id,
  trace_id, span_id, user_id, title, data, attributes`;

const iso = (d: Date | null) => (d ? d.toISOString() : null);
/**
 * SQL for one tag key over an error_events row (`a` is the table alias, `` or `e.`), the same expression the tag
 * breakdown groups by, so a filter matches exactly what was counted. `param` adds a bind value and returns its `$n`.
 */
function pgTagExpr(key: string, a: string, param: (v: unknown) => string): string {
  switch (key) {
    case 'environment': return `${a}environment`;
    case 'release': return `${a}release`;
    case 'service': return `${a}service`;
    case 'host': return `${a}host_id`;
    case 'browser': case 'os': case 'device': return `${a}data->'client'->>'${key}'`;
    case 'url':
      return `coalesce(nullif(${a}data->'request'->>'route', ''), substring(${a}data->'request'->>'url' from '^(?:[a-zA-Z][a-zA-Z0-9+.-]*://[^/?#]*)?([^?#]*)'))`;
    default: return `(CASE WHEN jsonb_typeof(${a}data->'tags') = 'object' THEN ${a}data->'tags'->>${param(key.slice(4))} END)`;
  }
}
const pgTagFilters = (filters: TagFilter[] | undefined, a: string, param: (v: unknown) => string) =>
  (filters ?? []).map((f) => ` AND left(${pgTagExpr(f.key, a, param)}, 200) = ${param(f.value)}`).join('');
/** Search words (whitespace-separated, at most 8). */
const searchWords = (q: string | undefined) => (q ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 8);
const escapeLike = (w: string) => w.replace(/[\\%_]/g, (c) => `\\${c}`);
function toIssue(r: Record<string, unknown>): Issue {
  return {
    id: r.id as string,
    projectId: r.project_id as string,
    fingerprint: r.fingerprint as string,
    title: r.title as string,
    culprit: r.culprit as string | null,
    exceptionType: r.exception_type as string,
    level: r.level as string,
    status: r.status as StoredIssueStatus,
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
    resolvedReleases: (r.resolved_releases as string[] | null) ?? null,
    ignoreUntil: iso(r.ignore_until as Date | null),
    ignoreUntilTimesSeen: r.ignore_until_count == null ? null : Number(r.ignore_until_count),
    mergedInto: (r.merged_into as string | null) ?? null,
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
    const { stored, newIssues, regressed, issueIds } = await this.recordWithIssueIds(events);
    return { stored, newIssues, regressed, issueIds };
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
      // An issue merged into another (ADR 0043) sends its new occurrences to that one. The final issues are locked in id
      // order in one statement; a merge committed in between is followed once more.
      const { rows: issues } = await client.query<{ id: string; project_id: string; fingerprint: string; target: string }>(
        `SELECT i.id, i.project_id, i.fingerprint, coalesce(i.merged_into, i.id) AS target FROM telemetry.issues i
         JOIN unnest($1::uuid[], $2::text[]) AS k(project_id, fingerprint) USING (project_id, fingerprint)`,
        [firsts.map((g) => g.event.projectId), firsts.map((g) => g.fingerprint)],
      );
      const target = new Map(issues.map((i) => [i.id, i.target]));
      for (let round = 0; round < 2; round++) {
        const { rows: locked } = await client.query<{ id: string; merged_into: string | null }>(
          `SELECT id, merged_into FROM telemetry.issues WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
          [[...new Set(target.values())]],
        );
        const moved = new Map(locked.filter((l) => l.merged_into).map((l) => [l.id, l.merged_into!]));
        if (!moved.size) break;
        for (const [k, v] of target) if (moved.has(v)) target.set(k, moved.get(v)!);
      }
      const issueId = new Map(issues.map((i) => [`${i.project_id}|${i.fingerprint}`, target.get(i.id)!]));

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
      const per = new Map<string, { n: number; min: Date; max: Date; maxRelease: string | null; envs: Set<string>; releases: Set<string>; hours: Map<number, number> }>();
      for (const r of inserted) {
        let a = per.get(r.issue_id);
        if (!a) per.set(r.issue_id, (a = { n: 0, min: r.ts, max: r.ts, maxRelease: r.release, envs: new Set(), releases: new Set(), hours: new Map() }));
        a.n++;
        if (r.release) a.releases.add(r.release);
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
        // Reopen (ADR 0043): a resolved issue on a newer event (when resolved in the next release: only in a release it
        // was not seen in before); an ignored one when its time has passed or its event count is reached.
        const { rows } = await client.query<{ reopen: boolean; unignore: boolean; release: string | null; was_ignored_until: Date | null; was_count: string | null }>(
          `WITH f AS (
             SELECT
               (status = 'resolved' AND $4 > resolved_at
                 AND (resolved_releases IS NULL OR EXISTS (SELECT 1 FROM unnest($7::text[]) r WHERE NOT (r = ANY (resolved_releases))))) AS reopen,
               (status = 'ignored' AND ((ignore_until IS NOT NULL AND $4 > ignore_until)
                 OR (ignore_until_count IS NOT NULL AND times_seen + $2 >= ignore_until_count))) AS unignore,
               ignore_until AS was_ignored_until, ignore_until_count AS was_count
             FROM telemetry.issues WHERE id = $1)
           UPDATE telemetry.issues i SET
             times_seen = i.times_seen + $2,
             first_seen = least(i.first_seen, $3),
             last_seen = greatest(i.last_seen, $4),
             last_release = CASE WHEN $4 >= i.last_seen THEN coalesce($5, i.last_release) ELSE i.last_release END,
             first_release = coalesce(i.first_release, $5),
             environments = ARRAY(SELECT DISTINCT unnest(i.environments || $6::text[]) ORDER BY 1),
             status = CASE WHEN f.reopen OR f.unignore THEN 'unresolved' ELSE i.status END,
             regressed_at = CASE WHEN f.reopen OR f.unignore THEN now() ELSE i.regressed_at END,
             resolved_at = CASE WHEN f.reopen THEN NULL ELSE i.resolved_at END,
             resolved_releases = CASE WHEN f.reopen THEN NULL ELSE i.resolved_releases END,
             ignore_until = CASE WHEN f.unignore THEN NULL ELSE i.ignore_until END,
             ignore_until_count = CASE WHEN f.unignore THEN NULL ELSE i.ignore_until_count END
           FROM f WHERE i.id = $1
           RETURNING f.reopen, f.unignore, i.last_release AS release, f.was_ignored_until, f.was_count::text`,
          [id, a.n, a.min, a.max, a.maxRelease, [...a.envs], [...a.releases]],
        );
        const row = rows[0];
        if (row?.reopen || row?.unignore) {
          regressed.push(id);
          const data = row.reopen
            ? { release: row.release }
            : row.was_count !== null && row.was_ignored_until === null
              ? { reason: 'count', count: Number(row.was_count) }
              : { reason: 'time', until: row.was_ignored_until?.toISOString() ?? null };
          await client.query(`INSERT INTO telemetry.issue_activity (id, issue_id, kind, data) VALUES ($1, $2, $3, $4)`, [
            uuidv7(), id, row.reopen ? 'regressed' : 'unignored', JSON.stringify(data),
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
    else where.push(`i.status <> 'merged'`);
    if (q.environment) where.push(`${add(q.environment)} = ANY (i.environments)`);
    if (q.assigneeId === null) where.push('i.assignee_id IS NULL');
    else if (q.assigneeId) where.push(`i.assignee_id = ${add(q.assigneeId)}`);
    if (q.since) where.push(`i.last_seen >= ${add(q.since)}`);
    // Every word must occur somewhere in the title or culprit, case-insensitively and as a substring: `TypeErr`,
    // `checkout.ts` and `read prop` all match. Issues are few per project (grouped), so no trigram index is needed.
    for (const word of searchWords(q.search)) where.push(`(i.title || ' ' || coalesce(i.culprit, '')) ILIKE ${add(`%${escapeLike(word)}%`)}`);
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

  async environments(scope: TenantScope) {
    const { rows } = await this.#pool.query(
      `SELECT DISTINCT e FROM telemetry.issues, unnest(environments) e
       WHERE organization_id = $1 AND project_id = $2 AND status <> 'merged' ORDER BY e LIMIT 100`,
      [scope.organizationId, scope.projectId],
    );
    return rows.map((r) => r.e as string);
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
    const ids = `issue_id IN ${withMerged(1)}`;
    const args = [issueId, scope.organizationId, scope.projectId];
    const [series, users, releases, envs] = await Promise.all([
      this.#pool.query(`SELECT hour, count FROM telemetry.issue_hourly WHERE issue_id = $1 AND hour >= $4 AND ${own} ORDER BY hour`, [...args, from]),
      this.#pool.query(
        `SELECT count(DISTINCT user_id)::int n, count(DISTINCT session_id)::int s FROM telemetry.error_events WHERE ${ids} AND project_id = $3 AND ts >= $4 AND ${own}`,
        [...args, from],
      ),
      this.#pool.query(
        `SELECT release, count(*)::int n FROM telemetry.error_events WHERE ${ids} AND project_id = $3 AND ts >= $4 AND release IS NOT NULL AND ${own}
         GROUP BY 1 ORDER BY 2 DESC LIMIT 10`,
        [...args, from],
      ),
      this.#pool.query(
        `SELECT environment, count(*)::int n FROM telemetry.error_events WHERE ${ids} AND project_id = $3 AND ts >= $4 AND environment IS NOT NULL AND ${own}
         GROUP BY 1 ORDER BY 2 DESC LIMIT 10`,
        [...args, from],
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

  async tags(scope: TenantScope, issueId: string, from: Date, filters?: TagFilter[]) {
    const p: unknown[] = [scope.organizationId, scope.projectId, issueId, from];
    const add = (v: unknown) => `$${p.push(v)}`;
    const builtin = (['environment', 'release', 'service', 'host', 'browser', 'os', 'device', 'url'] as const).map((k) => `('${k}', ${pgTagExpr(k, 'e.', add)})`);
    const { rows } = await this.#pool.query(
      `WITH e AS (
         SELECT environment, release, service, host_id, data FROM telemetry.error_events
         WHERE organization_id = $1 AND project_id = $2 AND issue_id IN ${withMerged(3)} AND ts >= $4${pgTagFilters(filters, '', add)}
       ), kv AS (
         SELECT x.k, x.v FROM e, LATERAL (VALUES ${builtin.join(', ')}) x(k, v)
         UNION ALL
         SELECT 'tag:' || t.key, t.value FROM e,
           jsonb_each_text(CASE WHEN jsonb_typeof(e.data->'tags') = 'object' THEN e.data->'tags' ELSE '{}'::jsonb END) t
       ), g AS (
         SELECT k, left(v, 200) v, count(*)::int n FROM kv WHERE v IS NOT NULL AND v <> '' GROUP BY 1, 2
       ), r AS (
         SELECT k, v, n, sum(n) OVER (PARTITION BY k)::int total, row_number() OVER (PARTITION BY k ORDER BY n DESC, v) rn FROM g
       )
       SELECT k, v, n, total FROM r WHERE rn <= 5`,
      p,
    );
    return toIssueTags(rows as { k: string; v: string; n: number; total: number }[]);
  }

  async events(scope: TenantScope, issueId: string, cursor: string | undefined, limit: number, order: 'asc' | 'desc' = 'desc', filters?: TagFilter[]) {
    const p: unknown[] = [scope.organizationId, scope.projectId, issueId];
    const add = (v: unknown) => `$${p.push(v)}`;
    const [cmp, dir] = order === 'asc' ? ['>', 'ASC'] : ['<', 'DESC'];
    let keyset = '';
    if (cursor) {
      const [ts, id] = decodeCursor(cursor, 2);
      keyset = `AND (ts, event_id) ${cmp} (${add(String(ts))}::timestamptz, ${add(String(id))}::uuid)`;
    }
    keyset += pgTagFilters(filters, '', add);
    const lim = Math.min(Math.max(limit, 1), 100);
    const { rows } = await this.#pool.query(
      `SELECT ${EVENT_COLS} FROM telemetry.error_events
       WHERE organization_id = $1 AND project_id = $2 AND issue_id IN ${withMerged(3)} ${keyset}
       ORDER BY ts ${dir}, event_id ${dir} LIMIT ${lim + 1}`,
      p,
    );
    const items = rows.slice(0, lim).map(toEvent);
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > lim && last ? encodeCursor([last.ts, last.eventId]) : null };
  }

  async event(scope: TenantScope, issueId: string, eventId: string) {
    const { rows } = await this.#pool.query(
      `SELECT ${EVENT_COLS} FROM telemetry.error_events WHERE organization_id = $1 AND project_id = $2 AND issue_id IN ${withMerged(3)} AND event_id = $4 LIMIT 1`,
      [scope.organizationId, scope.projectId, issueId, eventId],
    );
    return rows[0] ? toEvent(rows[0]) : null;
  }

  async update(scope: TenantScope, issueId: string, actorId: string | null, patch: IssueStatusPatch) {
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: before } = await client.query(
        `SELECT status, assignee_id, times_seen, resolved_releases, ignore_until, ignore_until_count FROM telemetry.issues
         WHERE organization_id = $1 AND project_id = $2 AND id = $3 FOR UPDATE`,
        [scope.organizationId, scope.projectId, issueId],
      );
      const b = before[0];
      if (!b || b.status === 'merged') {
        await client.query('ROLLBACK');
        return null;
      }
      if (patch.status) {
        const releases = patch.status === 'resolved' && patch.resolvedReleases ? patch.resolvedReleases : null;
        const until = patch.status === 'ignored' ? (patch.ignoreUntil ?? null) : null;
        const count = patch.status === 'ignored' && patch.ignoreForEvents ? Number(b.times_seen) + patch.ignoreForEvents : null;
        const same =
          patch.status === b.status &&
          JSON.stringify(releases) === JSON.stringify(b.resolved_releases ?? null) &&
          (until?.getTime() ?? null) === ((b.ignore_until as Date | null)?.getTime() ?? null) &&
          count === (b.ignore_until_count === null ? null : Number(b.ignore_until_count));
        if (!same) {
          await client.query(
            `UPDATE telemetry.issues SET status = $2,
               resolved_at = CASE WHEN $2 = 'resolved' THEN coalesce(CASE WHEN status = 'resolved' THEN resolved_at END, now()) ELSE NULL END,
               resolved_releases = $3, ignore_until = $4, ignore_until_count = $5
             WHERE id = $1`,
            [issueId, patch.status, releases, until, count],
          );
          const data: Record<string, unknown> = { from: b.status, to: patch.status };
          if (releases) data.nextRelease = true;
          if (until) data.until = until.toISOString();
          if (patch.ignoreForEvents) data.forEvents = patch.ignoreForEvents;
          await client.query(`INSERT INTO telemetry.issue_activity (id, issue_id, user_id, kind, data) VALUES ($1, $2, $3, 'status', $4)`, [
            uuidv7(), issueId, actorId, JSON.stringify(data),
          ]);
        }
      }
      if (patch.assigneeId !== undefined && patch.assigneeId !== b.assignee_id) {
        await client.query(`UPDATE telemetry.issues SET assignee_id = $2 WHERE id = $1`, [issueId, patch.assigneeId]);
        await client.query(`INSERT INTO telemetry.issue_activity (id, issue_id, user_id, kind, data) VALUES ($1, $2, $3, 'assigned', $4)`, [
          uuidv7(), issueId, actorId, JSON.stringify({ assigneeId: patch.assigneeId, ...(patch.reason ? { reason: patch.reason } : {}) }),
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

  async merge(scope: TenantScope, targetId: string, sourceIds: string[], actorId: string | null) {
    const sources = [...new Set(sourceIds)].filter((id) => id !== targetId);
    if (!sources.length) return this.get(scope, targetId);
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      // Everything already merged into a source moves with it; all rows locked in id order (as record() does).
      const { rows: locked } = await client.query<{ id: string; status: string; merged_into: string | null; title: string }>(
        `SELECT id, status, merged_into, title FROM telemetry.issues
         WHERE organization_id = $1 AND project_id = $2 AND (id = ANY($3::uuid[]) OR merged_into = ANY($4::uuid[]))
         ORDER BY id FOR UPDATE`,
        [scope.organizationId, scope.projectId, [targetId, ...sources], sources],
      );
      const byId = new Map(locked.map((l) => [l.id, l]));
      const t = byId.get(targetId);
      if (!t || t.status === 'merged' || sources.some((id) => !byId.has(id) || byId.get(id)!.status === 'merged')) {
        await client.query('ROLLBACK');
        return null;
      }
      const moving = locked.filter((l) => l.id !== targetId).map((l) => l.id);
      await client.query(
        `WITH src AS (SELECT * FROM telemetry.issues WHERE id = ANY($2::uuid[]))
         UPDATE telemetry.issues i SET
           -- issues already merged into a source are counted in it
           times_seen = i.times_seen + (SELECT coalesce(sum(times_seen), 0) FROM src WHERE status <> 'merged'),
           first_seen = least(i.first_seen, (SELECT min(first_seen) FROM src)),
           last_seen = greatest(i.last_seen, (SELECT max(last_seen) FROM src)),
           first_release = CASE WHEN (SELECT min(first_seen) FROM src) < i.first_seen
             THEN coalesce((SELECT first_release FROM src ORDER BY first_seen LIMIT 1), i.first_release) ELSE i.first_release END,
           last_release = CASE WHEN (SELECT max(last_seen) FROM src) > i.last_seen
             THEN coalesce((SELECT last_release FROM src ORDER BY last_seen DESC LIMIT 1), i.last_release) ELSE i.last_release END,
           environments = ARRAY(SELECT DISTINCT e FROM (SELECT unnest(i.environments) e UNION SELECT unnest(environments) FROM src) x ORDER BY 1)
         WHERE i.id = $1`,
        [targetId, moving],
      );
      await client.query(
        `INSERT INTO telemetry.issue_hourly (issue_id, hour, count)
         SELECT $1, hour, sum(count) FROM telemetry.issue_hourly WHERE issue_id = ANY($2::uuid[]) GROUP BY hour
         ON CONFLICT (issue_id, hour) DO UPDATE SET count = telemetry.issue_hourly.count + excluded.count`,
        [targetId, moving],
      );
      await client.query(`DELETE FROM telemetry.issue_hourly WHERE issue_id = ANY($1::uuid[])`, [moving]);
      await client.query(
        `UPDATE telemetry.issues SET status = 'merged', merged_into = $1, resolved_at = NULL, resolved_releases = NULL,
           ignore_until = NULL, ignore_until_count = NULL WHERE id = ANY($2::uuid[])`,
        [targetId, moving],
      );
      await client.query(`INSERT INTO telemetry.issue_activity (id, issue_id, user_id, kind, data) VALUES ($1, $2, $3, 'merged', $4)`, [
        uuidv7(), targetId, actorId, JSON.stringify({ issues: sources.map((id) => ({ id, title: byId.get(id)!.title })) }),
      ]);
      for (const id of sources)
        await client.query(`INSERT INTO telemetry.issue_activity (id, issue_id, user_id, kind, data) VALUES ($1, $2, $3, 'merged', $4)`, [
          uuidv7(), id, actorId, JSON.stringify({ into: { id: targetId, title: t.title } }),
        ]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    return this.get(scope, targetId);
  }

  /** The issue and the ids merged into it (ChIssueStore reads occurrences of all of them). */
  async mergedIds(issueId: string): Promise<string[]> {
    const { rows } = await this.#pool.query(`SELECT id FROM telemetry.issues WHERE id = $1 OR merged_into = $1`, [issueId]);
    return rows.length ? rows.map((r) => r.id as string) : [issueId];
  }

  async releasesOf(scope: TenantScope, issueId: string) {
    if (this.#claims) return [];
    const { rows } = await this.#pool.query(
      `SELECT DISTINCT release FROM telemetry.error_events
       WHERE organization_id = $1 AND project_id = $2 AND issue_id IN ${withMerged(3)} AND release IS NOT NULL LIMIT 1000`,
      [scope.organizationId, scope.projectId, issueId],
    );
    return rows.map((r) => r.release as string);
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

  async issueSessions(scope: TenantScope, issueId: string, limit: number, from: Date) {
    if (this.#claims) return [];
    const { rows } = await this.#pool.query(
      `SELECT session_id, max(ts) last_ts FROM telemetry.error_events
       WHERE organization_id = $1 AND project_id = $2 AND issue_id IN ${withMerged(3)} AND session_id IS NOT NULL AND ts >= $5
       GROUP BY session_id ORDER BY last_ts DESC LIMIT $4`,
      [scope.organizationId, scope.projectId, issueId, limit, from],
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
