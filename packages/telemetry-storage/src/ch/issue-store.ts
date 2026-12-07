import { decodeCursor, encodeCursor } from '@moooni/shared';
import type { NormalizedEvent } from '@moooni/telemetry-schema';
import type { TenantScope } from '../types.ts';
import { toIssueTags, type TagFilter, type ErrorEventRecord, type GroupedErrorEvent, type IssueStatusPatch, type IssueStore, type IssueListQuery, type SessionError } from '../issue-types.ts';
import type { PgIssueStore } from '../pg/issue-store.ts';
import { type ClickHouseClient, Params, chTime, iso, nz, rows } from './client.ts';
import { dedupToken, freshEvents } from './dedup.ts';

const EVENT_COLS = `toString(event_id) eid, toString(issue_id) iid, toUnixTimestamp64Milli(ts) ts_ms, level, toString(application_id) aid, environment,
  release, service, host_id, session_id, request_id, trace_id, span_id, user_id, title, data, attributes`;

function toEvent(r: Record<string, unknown>): ErrorEventRecord {
  return {
    eventId: r.eid as string, issueId: r.iid as string, ts: iso(r.ts_ms as number), level: r.level as string, applicationId: nz(r.aid),
    environment: nz(r.environment), release: nz(r.release), service: nz(r.service), hostId: nz(r.host_id), sessionId: nz(r.session_id),
    requestId: nz(r.request_id), traceId: nz(r.trace_id), spanId: nz(r.span_id), userId: nz(r.user_id), title: r.title as string,
    data: JSON.parse((r.data as string) || '{}') as Record<string, unknown>,
    attributes: JSON.parse((r.attributes as string) || '{}') as Record<string, unknown>,
  };
}

const jx = (...path: string[]) => `JSONExtractString(data, ${path.map((x) => `'${x}'`).join(', ')})`;
/**
 * ClickHouse SQL for one tag key over an error_events row: the same expression the tag breakdown groups by, so a filter
 * matches exactly what was counted. Custom tag values as text, like PostgreSQL's `->>` (strings unquoted, others raw).
 */
function chTagExpr(key: string, p: Params): string {
  switch (key) {
    case 'environment': return 'environment';
    case 'release': return 'release';
    case 'service': return 'service';
    case 'host': return 'host_id';
    case 'browser': case 'os': case 'device': return jx('client', key);
    case 'url': return `if(${jx('request', 'route')} != '', ${jx('request', 'route')}, path(${jx('request', 'url')}))`;
    default: {
      const name = p.add(key.slice(4), 'String');
      return `if(JSONType(data, 'tags', ${name}) = 'String', JSONExtractString(data, 'tags', ${name}), JSONExtractRaw(data, 'tags', ${name}))`;
    }
  }
}
const chTagFilters = (filters: TagFilter[] | undefined, p: Params) =>
  (filters ?? []).map((f) => ` AND substring(${chTagExpr(f.key, p)}, 1, 200) = ${p.add(f.value, 'String')}`).join('');

/**
 * Issues in PostgreSQL, occurrences in ClickHouse (ADR 0010 / 0019). `record` runs the PostgreSQL issue transaction
 * in claims mode — event ids are claimed there, so counters, regressions and new-issue detection stay exact on
 * retries — and then writes the occurrences to ClickHouse, skipping those already stored. A retry after a ClickHouse
 * failure therefore changes no counter and writes the missing rows.
 */
export class ChIssueStore implements IssueStore {
  readonly #ch: ClickHouseClient;
  readonly #pg: PgIssueStore;
  constructor(ch: ClickHouseClient, pg: PgIssueStore) {
    this.#ch = ch;
    this.#pg = pg;
  }

  async record(events: GroupedErrorEvent[]) {
    if (events.length === 0) return { stored: 0, newIssues: [], regressed: [], issueIds: new Map<string, string>() };
    const res = await this.#pg.recordWithIssueIds(events);
    const byEvent = new Map(events.map((g) => [`${g.event.projectId}/${g.event.eventId}`, g]));
    // Occurrences PostgreSQL found under another timestamp are not written again (ADR 0041).
    const candidates = events.filter((g) => !res.duplicates.has(`${g.event.projectId}/${g.event.eventId}/${g.event.ts}`));
    const fresh = await freshEvents(this.#ch, 'error_events', candidates.map((g) => g.event) as NormalizedEvent[]);
    const values = fresh.flatMap((e) => {
      const g = byEvent.get(`${e.projectId}/${e.eventId}`)!;
      const issueId = res.issueIds.get(`${e.projectId}|${g.fingerprint}`);
      if (!issueId) return [];
      return [{
        organization_id: e.organizationId, project_id: e.projectId, application_id: e.applicationId, issue_id: issueId, event_id: e.eventId,
        ts: chTime(e.ts), received_at: chTime(e.receivedAt), level: g.level, environment: e.environment ?? '', release: e.release ?? '',
        service: e.service ?? '', host_id: e.hostId ?? '', session_id: e.sessionId ?? '', request_id: e.requestId ?? '', trace_id: e.traceId ?? '',
        span_id: e.spanId ?? '', user_id: g.userId ?? '', title: g.title, data: JSON.stringify(e.data), attributes: JSON.stringify(e.attributes),
      }];
    });
    if (values.length)
      await this.#ch.insert({ table: 'error_events', values, format: 'JSONEachRow', clickhouse_settings: { insert_deduplication_token: dedupToken(fresh) } });
    return { stored: res.stored, newIssues: res.newIssues, regressed: res.regressed, issueIds: res.issueIds };
  }

  list(q: IssueListQuery) {
    return this.#pg.list(q);
  }
  environments(scope: TenantScope) {
    return this.#pg.environments(scope);
  }
  get(scope: TenantScope, issueId: string) {
    return this.#pg.get(scope, issueId);
  }
  findProject(issueId: string) {
    return this.#pg.findProject(issueId);
  }
  update(scope: TenantScope, issueId: string, actorId: string | null, patch: IssueStatusPatch) {
    return this.#pg.update(scope, issueId, actorId, patch);
  }
  merge(scope: TenantScope, targetId: string, sourceIds: string[], actorId: string | null) {
    return this.#pg.merge(scope, targetId, sourceIds, actorId);
  }
  async releasesOf(scope: TenantScope, issueId: string) {
    const p = new Params();
    const w = await this.#scope(scope, issueId, p);
    const r = await rows<{ v: string }>(this.#ch, `SELECT DISTINCT release v FROM error_events WHERE ${w} AND release != '' LIMIT 1000`, p);
    return r.map((x) => x.v);
  }
  comment(scope: TenantScope, issueId: string, actorId: string, text: string) {
    return this.#pg.comment(scope, issueId, actorId, text);
  }
  activity(scope: TenantScope, issueId: string) {
    return this.#pg.activity(scope, issueId);
  }
  newOrRegressed(projectIds: string[], since: Date, includeRegressions: boolean) {
    return this.#pg.newOrRegressed(projectIds, since, includeRegressions);
  }
  statuses(issueIds: string[]) {
    return this.#pg.statuses(issueIds);
  }

  /** Occurrences of the issue and of the issues merged into it (ADR 0043). */
  async #scope(scope: TenantScope, issueId: string, p: Params): Promise<string> {
    const ids = await this.#pg.mergedIds(issueId);
    return `organization_id = ${p.add(scope.organizationId, 'UUID')} AND project_id = ${p.add(scope.projectId, 'UUID')} AND issue_id IN ${p.add(ids, 'Array(UUID)')}`;
  }

  async stats(scope: TenantScope, issueId: string, from: Date) {
    // The hourly series comes from PostgreSQL (issue_hourly); users, releases and environments from the occurrences.
    const p = new Params();
    const w = await this.#scope(scope, issueId, p);
    // Bounded to the window (the sort key is …, issue_id, ts) and approximate counts (uniq, ~1 % error): an issue with
    // millions of events must not scan its whole retention on every page view.
    const t = `${w} AND ts >= ${p.time(from)}`;
    const [base, users, releases, envs] = await Promise.all([
      this.#pg.stats(scope, issueId, from),
      rows<{ n: number; s: number }>(this.#ch, `SELECT uniqIf(user_id, user_id != '') n, uniqIf(session_id, session_id != '') s FROM error_events WHERE ${t}`, p),
      rows<{ v: string; n: number }>(this.#ch, `SELECT release v, count() n FROM error_events WHERE ${t} AND release != '' GROUP BY v ORDER BY n DESC LIMIT 10`, p),
      rows<{ v: string; n: number }>(this.#ch, `SELECT environment v, count() n FROM error_events WHERE ${t} AND environment != '' GROUP BY v ORDER BY n DESC LIMIT 10`, p),
    ]);
    return {
      series: base.series,
      users: Number(users[0]?.n ?? 0),
      sessions: Number(users[0]?.s ?? 0),
      releases: releases.map((r) => ({ release: r.v, count: Number(r.n) })),
      environments: envs.map((r) => ({ environment: r.v, count: Number(r.n) })),
    };
  }

  async tags(scope: TenantScope, issueId: string, from: Date, filters?: TagFilter[]) {
    const p = new Params();
    const w = `${await this.#scope(scope, issueId, p)} AND ts >= ${p.time(from)}${chTagFilters(filters, p)}`;
    const builtin = (['environment', 'release', 'service', 'host', 'browser', 'os', 'device', 'url'] as const).map((k) => `('${k}', ${chTagExpr(k, p)})`);
    const r = await rows<{ k: string; v: string; n: number; total: number }>(
      this.#ch,
      `SELECT k, v, n, sum(n) OVER (PARTITION BY k) total FROM (
         SELECT kv.1 k, substring(kv.2, 1, 200) v, count() n FROM error_events
         ARRAY JOIN arrayConcat(
           [${builtin.join(', ')}],
           -- Every tag value as text, like PostgreSQL's jsonb_each_text: strings unquoted, numbers and booleans as written.
           arrayMap(x -> (concat('tag:', x.1), if(startsWith(x.2, '"'), JSONExtractString(x.2), x.2)), JSONExtractKeysAndValuesRaw(data, 'tags'))
         ) AS kv
         WHERE ${w} AND kv.2 != ''
         GROUP BY k, v
       ) ORDER BY k, n DESC, v LIMIT 5 BY k`,
      p,
    );
    return toIssueTags(r);
  }

  async events(scope: TenantScope, issueId: string, cursor: string | undefined, limit: number, order: 'asc' | 'desc' = 'desc', filters?: TagFilter[]) {
    const p = new Params();
    const [cmp, dir] = order === 'asc' ? ['>', 'ASC'] : ['<', 'DESC'];
    let w = (await this.#scope(scope, issueId, p)) + chTagFilters(filters, p);
    if (cursor) {
      const [ts, id] = decodeCursor(cursor, 2);
      w += ` AND (ts, event_id) ${cmp} (${p.time(Date.parse(String(ts)))}, ${p.add(String(id), 'UUID')})`;
    }
    const lim = Math.min(Math.max(limit, 1), 100);
    const r = await rows(this.#ch, `SELECT ${EVENT_COLS} FROM error_events WHERE ${w} ORDER BY ts ${dir}, event_id ${dir} LIMIT 1 BY event_id LIMIT ${lim + 1}`, p);
    const items = r.slice(0, lim).map(toEvent);
    const last = items[items.length - 1];
    return { items, nextCursor: r.length > lim && last ? encodeCursor([last.ts, last.eventId]) : null };
  }

  async event(scope: TenantScope, issueId: string, eventId: string) {
    const p = new Params();
    const w = await this.#scope(scope, issueId, p);
    const [r] = await rows(this.#ch, `SELECT ${EVENT_COLS} FROM error_events WHERE ${w} AND event_id = ${p.add(eventId, 'UUID')} LIMIT 1`, p);
    return r ? toEvent(r) : null;
  }

  async errorCounts(projectIds: string[], from: Date, to: Date) {
    if (!projectIds.length) return new Map<string, number>();
    const p = new Params();
    const r = await rows<{ pid: string; n: number }>(this.#ch, `SELECT toString(project_id) pid, count() n FROM error_events
      WHERE project_id IN ${p.add(projectIds, 'Array(UUID)')} AND ts >= ${p.time(from)} AND ts < ${p.time(to)} GROUP BY project_id`, p);
    return new Map(r.map((x) => [x.pid, Number(x.n)]));
  }

  async sessionErrors(scope: TenantScope, sessionId: string, from: Date, to: Date): Promise<SessionError[]> {
    const p = new Params();
    const r = await rows<Record<string, unknown>>(
      this.#ch,
      `SELECT toString(event_id) eid, toString(issue_id) iid, toUnixTimestamp64Milli(ts) ms, title, level FROM error_events
       WHERE organization_id = ${p.add(scope.organizationId, 'UUID')} AND project_id = ${p.add(scope.projectId, 'UUID')}
         AND session_id = ${p.add(sessionId, 'String')} AND ts >= ${p.time(from)} AND ts < ${p.time(to)}
       ORDER BY ts LIMIT 1 BY event_id LIMIT 100`,
      p,
    );
    return r.map((x) => ({ eventId: x.eid as string, issueId: x.iid as string, ts: new Date(Number(x.ms)).toISOString(), title: x.title as string, level: x.level as string }));
  }

  async issueSessions(scope: TenantScope, issueId: string, limit: number, from: Date) {
    const p = new Params();
    const w = `${await this.#scope(scope, issueId, p)} AND ts >= ${p.time(from)}`;
    const r = await rows<{ sid: string; ms: string }>(
      this.#ch,
      `SELECT session_id sid, toUnixTimestamp64Milli(max(ts)) ms FROM error_events
       WHERE ${w} AND session_id != ''
       GROUP BY session_id ORDER BY max(ts) DESC LIMIT ${p.add(limit, 'UInt32')}`,
      p,
    );
    return r.map((x) => ({ sessionId: x.sid, lastTs: new Date(Number(x.ms)) }));
  }

  async countSince(organizationId: string, since: Date) {
    const p = new Params();
    const [r] = await rows<{ n: number }>(this.#ch, `SELECT count() n FROM error_events WHERE organization_id = ${p.add(organizationId, 'UUID')} AND ts >= ${p.time(since)}`, p);
    return Number(r?.n ?? 0);
  }
}
