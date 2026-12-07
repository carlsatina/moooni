import { Type } from '@fastify/type-provider-typebox';
import { AppError, encodeCursor, notFound, type OwnerMatch } from '@moooni/shared';
import { MAX_TAG_FILTERS, isTagKey, type TagFilter } from '@moooni/telemetry-storage';
import type { App, Services } from '../types.ts';
import { DateTime, IdParams, Nullable, Uuid, errorResponses } from '../schemas.ts';
import { projectAccess } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';

const DAY = 86_400_000;
const Status = Type.Union([Type.Literal('unresolved'), Type.Literal('resolved'), Type.Literal('ignored')]);
const StoredStatus = Type.Union([Type.Literal('unresolved'), Type.Literal('resolved'), Type.Literal('ignored'), Type.Literal('merged')]);
const Person = Type.Object({ id: Uuid, name: Type.String(), email: Type.String() });

const Issue = Type.Object({
  id: Uuid,
  projectId: Uuid,
  title: Type.String(),
  culprit: Nullable(Type.String()),
  exceptionType: Type.String(),
  level: Type.String(),
  status: StoredStatus,
  grouping: Type.String({ description: 'custom | stacktrace | message' }),
  firstSeen: DateTime,
  lastSeen: DateTime,
  timesSeen: Type.Integer(),
  firstRelease: Nullable(Type.String()),
  lastRelease: Nullable(Type.String()),
  environments: Type.Array(Type.String()),
  resolvedAt: Nullable(DateTime),
  regressedAt: Nullable(DateTime),
  assignee: Nullable(Person),
  resolvedInNextRelease: Type.Boolean({ description: 'Resolved: reopens only when the error happens in a release it was not seen in before' }),
  ignoreUntil: Nullable(DateTime),
  ignoreUntilTimesSeen: Nullable(Type.Integer({ description: 'Ignored: reopens when timesSeen reaches this' })),
  mergedInto: Nullable(Uuid),
});

const ErrorEvent = Type.Object({
  eventId: Uuid,
  issueId: Uuid,
  ts: DateTime,
  level: Type.String(),
  applicationId: Nullable(Type.String()),
  environment: Nullable(Type.String()),
  release: Nullable(Type.String()),
  service: Nullable(Type.String()),
  hostId: Nullable(Type.String()),
  sessionId: Nullable(Type.String()),
  requestId: Nullable(Type.String()),
  traceId: Nullable(Type.String()),
  spanId: Nullable(Type.String()),
  userId: Nullable(Type.String()),
  title: Type.String(),
  data: Type.Record(Type.String(), Type.Unknown()),
  attributes: Type.Record(Type.String(), Type.Unknown()),
  cursor: Type.String({ description: 'Pass as `cursor` to page on from this event, in either order' }),
});
const TagFilters = Type.Optional(
  Type.Array(Type.String({ pattern: '^[^=]{1,104}=.{1,200}$' }), {
    maxItems: MAX_TAG_FILTERS,
    description: '`key=value`, repeatable: only events whose tag `key` (as returned by `/tags`: `browser`, `release`, `tag:plan`…) has exactly `value`',
  }),
);
/** `key=value` strings → filters (split at the first `=`); unknown keys are refused. */
function parseTagFilters(raw: string[] | undefined): TagFilter[] | undefined {
  if (!raw?.length) return undefined;
  return raw.map((r) => {
    const i = r.indexOf('=');
    const f = { key: r.slice(0, i), value: r.slice(i + 1) };
    if (!isTagKey(f.key)) throw new AppError('VALIDATION_FAILED', `Unknown tag key \`${f.key}\`: use one of environment, release, browser, os, device, url, service, host or tag:<name>`);
    return f;
  });
}
const filterKey = (f: TagFilter[] | undefined) => (f ? JSON.stringify(f.map((x) => [x.key, x.value]).sort()) : '');
const withCursor = <T extends { ts: string; eventId: string }>(e: T) => ({ ...e, cursor: encodeCursor([e.ts, e.eventId]) });

const Activity = Type.Object({
  id: Uuid,
  ts: DateTime,
  kind: Type.String(),
  user: Nullable(Person),
  data: Type.Record(Type.String(), Type.Unknown()),
});

const OwnerRule = Type.Object({
  matchOn: Type.Union([Type.Literal('path'), Type.Literal('url'), Type.Literal('type'), Type.Literal('service')], {
    description: 'path (stack frame file or module), url (request path or route), type (exception type), service',
  }),
  pattern: Type.String({ minLength: 1, maxLength: 200, description: 'Without `*`: contained anywhere. With wildcards: `*` within one folder, `**` across folders (ADR 0044)' }),
  assigneeId: Uuid,
});

const PERIODS = { '24h': 1, '7d': 7, '14d': 14, '30d': 30 } as const;
/** Detail stats (users, sessions, releases, environments, session outcome, tags) cover the chosen chart window. */
const STATS_TTL_MS = 30_000;
const Period = Type.Union(Object.keys(PERIODS).map((k) => Type.Literal(k)));
type PeriodKey = keyof typeof PERIODS;
const periodStart = (period: string | undefined) => new Date(Date.now() - PERIODS[(period ?? '14d') as PeriodKey] * DAY);

const PatchFields = {
  status: Type.Optional(Status),
  assigneeId: Type.Optional(Nullable(Uuid)),
  inNextRelease: Type.Optional(Type.Boolean({ description: 'With status resolved' })),
  ignoreUntil: Type.Optional(DateTime),
  ignoreForEvents: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000, description: 'With status ignored' })),
};
interface PatchBody { status?: 'unresolved' | 'resolved' | 'ignored'; assigneeId?: string | null; inNextRelease?: boolean; ignoreUntil?: string; ignoreForEvents?: number }

function checkPatch(b: PatchBody): void {
  if (b.inNextRelease && b.status !== 'resolved') throw new AppError('VALIDATION_FAILED', '`inNextRelease` needs status resolved');
  if ((b.ignoreUntil || b.ignoreForEvents) && b.status !== 'ignored') throw new AppError('VALIDATION_FAILED', '`ignoreUntil` and `ignoreForEvents` need status ignored');
  if (b.ignoreUntil && b.ignoreForEvents) throw new AppError('VALIDATION_FAILED', 'Use either `ignoreUntil` or `ignoreForEvents`');
  if (b.ignoreUntil && Date.parse(b.ignoreUntil) <= Date.now()) throw new AppError('VALIDATION_FAILED', '`ignoreUntil` must be in the future');
}
const NO_RELEASE = 'This error has no release information, so it cannot be resolved in the next release. Set `release` in the SDK, or resolve it now.';

export async function issueRoutes(app: App, s: Services): Promise<void> {
  async function people(ids: (string | null)[]) {
    const unique = [...new Set(ids.filter((x): x is string => !!x))];
    if (!unique.length) return new Map<string, { id: string; name: string; email: string }>();
    const users = await s.prisma.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true, email: true } });
    return new Map(users.map((u) => [u.id, u]));
  }
  /**
   * Of the most recent sessions this issue happened in, how many had website analytics and how many of those ended at
   * the error (no page view or custom event after its last occurrence in the visit). ADR 0042.
   */
  async function sessionOutcome(scope: { organizationId: string; projectId: string }, issueId: string, from: Date) {
    const recent = await s.issues.issueSessions(scope, issueId, 1000, from);
    if (!recent.length) return null;
    const times = recent.map((r) => r.lastTs.getTime());
    const spans = await s.analytics.sessionSpans(
      { ...scope, from: new Date(Math.min(...times) - DAY), to: new Date(Math.max(...times) + DAY) },
      recent.map((r) => r.sessionId),
    );
    let tracked = 0;
    let ended = 0;
    for (const r of recent) {
      const span = spans.get(r.sessionId);
      if (!span) continue;
      tracked++;
      if (span.last.getTime() <= r.lastTs.getTime()) ended++;
    }
    return tracked ? { sampled: recent.length, tracked, ended } : null;
  }

  async function withAssignees<T extends { assigneeId: string | null; resolvedReleases: string[] | null }>(items: T[]) {
    const map = await people(items.map((i) => i.assigneeId));
    return items.map(({ assigneeId, resolvedReleases, ...rest }) => ({
      ...rest,
      resolvedInNextRelease: resolvedReleases !== null,
      assignee: assigneeId ? (map.get(assigneeId) ?? null) : null,
    }));
  }
  async function checkAssignee(organizationId: string, assigneeId: string | null | undefined) {
    if (!assigneeId) return;
    const m = await s.prisma.membership.findUnique({ where: { organizationId_userId: { organizationId, userId: assigneeId } } });
    if (!m) throw new AppError('VALIDATION_FAILED', 'The assignee must be a member of this organization');
  }
  /** Applies a validated patch to one issue. `NO_RELEASE` when it cannot be resolved in the next release; null when not found. */
  async function applyPatch(scope: { organizationId: string; projectId: string }, issueId: string, actor: string | null, b: PatchBody) {
    let resolvedReleases: string[] | undefined;
    if (b.inNextRelease) {
      const issue = await s.issues.get(scope, issueId);
      if (!issue) return null;
      resolvedReleases = [...new Set([...(await s.issues.releasesOf(scope, issue.id)), ...(issue.lastRelease ? [issue.lastRelease] : [])])].sort();
      if (!resolvedReleases.length) return NO_RELEASE;
    }
    return s.issues.update(scope, issueId, actor, {
      ...(b.status ? { status: b.status } : {}),
      ...(b.assigneeId !== undefined ? { assigneeId: b.assigneeId } : {}),
      ...(resolvedReleases ? { resolvedReleases } : {}),
      ...(b.ignoreUntil ? { ignoreUntil: new Date(b.ignoreUntil) } : {}),
      ...(b.ignoreForEvents ? { ignoreForEvents: b.ignoreForEvents } : {}),
    });
  }

  // Detail stats read every occurrence in the window; the page refetches on focus and after every action, so keep
  // the result briefly per issue (per API process). Merging invalidates the target.
  const statsCache = new Map<string, { at: number; value: Promise<unknown> }>();
  function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const hit = statsCache.get(key);
    if (hit && now - hit.at < STATS_TTL_MS) return hit.value as Promise<T>;
    if (statsCache.size > 1000) for (const [k, v] of statsCache) if (now - v.at >= STATS_TTL_MS) statsCache.delete(k);
    const value = load();
    statsCache.set(key, { at: now, value });
    value.catch(() => statsCache.delete(key));
    return value;
  }
  const forgetIssue = (issueId: string) => {
    for (const k of statsCache.keys()) if (k.startsWith(`${issueId}:`)) statsCache.delete(k);
  };
  async function loadStats(scope: { organizationId: string; projectId: string }, issueId: string, from: Date) {
    const [stats, outcome] = await Promise.all([s.issues.stats(scope, issueId, from), sessionOutcome(scope, issueId, from)]);
    return { ...stats, sessionOutcome: outcome };
  }

  /** Resolves an issue id to its project and checks the caller's permission there (404 when not visible). */
  async function issueAccess(req: Parameters<typeof projectAccess>[0], issueId: string, perm: 'telemetry:read' | 'issue:manage') {
    const where = await s.issues.findProject(issueId);
    if (!where) throw notFound('Issue');
    const { project } = await projectAccess(req, s, where.projectId, perm).catch((err) => {
      throw err instanceof AppError && err.code === 'NOT_FOUND' ? notFound('Issue') : err;
    });
    return { organizationId: project.organizationId, projectId: project.id };
  }

  app.get(
    '/projects/:projectId/issues',
    {
      schema: {
        tags: ['issues'],
        description: 'Error issues, most recently seen first by default. `hourly` is the occurrence count per hour for the last 24 h.',
        params: IdParams('projectId'),
        querystring: Type.Object({
          status: Type.Optional(Status),
          environment: Type.Optional(Type.String({ maxLength: 64 })),
          assignee: Type.Optional(Type.String({ description: '`me`, `none` or a user id', maxLength: 36 })),
          q: Type.Optional(Type.String({ maxLength: 200 })),
          period: Type.Optional(Type.Union(Object.keys(PERIODS).map((k) => Type.Literal(k)), { description: 'only issues seen in this period' })),
          sort: Type.Optional(Type.Union([Type.Literal('last_seen'), Type.Literal('first_seen'), Type.Literal('events')])),
          cursor: Type.Optional(Type.String({ maxLength: 500 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
        }),
        response: {
          200: Type.Object({
            data: Type.Array(Type.Object({ ...Issue.properties, hourly: Type.Array(Type.Integer()) })),
            nextCursor: Nullable(Type.String()),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'telemetry:read');
      const q = req.query;
      let assigneeId: string | null | undefined;
      if (q.assignee === 'none') assigneeId = null;
      else if (q.assignee === 'me') assigneeId = req.principal?.kind === 'user' ? req.principal.userId : undefined;
      else if (q.assignee) {
        if (!/^[0-9a-f-]{36}$/i.test(q.assignee)) throw new AppError('VALIDATION_FAILED', 'assignee must be me, none or a user id');
        assigneeId = q.assignee;
      }
      const page = await s.issues.list({
        organizationId: project.organizationId,
        projectId: project.id,
        ...(q.status ? { status: q.status } : {}),
        ...(q.environment ? { environment: q.environment } : {}),
        ...(assigneeId !== undefined ? { assigneeId } : {}),
        ...(q.q?.trim() ? { search: q.q.trim() } : {}),
        ...(q.period ? { since: new Date(Date.now() - PERIODS[q.period as keyof typeof PERIODS] * DAY) } : {}),
        sort: q.sort ?? 'last_seen',
        ...(q.cursor ? { cursor: q.cursor } : {}),
        limit: q.limit ?? 25,
      });
      return { data: await withAssignees(page.items), nextCursor: page.nextCursor };
    },
  );

  app.get(
    '/issues/:issueId',
    {
      schema: {
        tags: ['issues'],
        description: 'An issue with its statistics over `period` (default 14d), kept for up to 30 s.',
        params: IdParams('issueId'),
        querystring: Type.Object({ period: Type.Optional(Period) }),
        response: {
          200: Type.Object({
            data: Issue,
            stats: Type.Object({
              series: Type.Array(Type.Object({ ts: DateTime, count: Type.Integer() }), { description: 'hourly, over `period`' }),
              users: Type.Integer({ description: 'Distinct users over `period` (approximate above ~10,000)' }),
              sessions: Type.Integer({ description: 'Distinct sessions (browser SDK: visits) the error happened in over `period` (approximate above ~10,000)' }),
              sessionOutcome: Nullable(
                Type.Object(
                  {
                    sampled: Type.Integer({ description: 'Most recent sessions looked at (at most 1,000)' }),
                    tracked: Type.Integer({ description: 'Of those, sessions with website analytics' }),
                    ended: Type.Integer({ description: 'Of the tracked, visits with no page view or custom event after the error' }),
                  },
                  { description: 'Whether visitors carried on after the error; null when no session has analytics data' },
                ),
              ),
              releases: Type.Array(Type.Object({ release: Type.String(), count: Type.Integer() }), { description: 'Top 10 over `period`' }),
              environments: Type.Array(Type.Object({ environment: Type.String(), count: Type.Integer() }), { description: 'Top 10 over `period`' }),
            }, { description: 'Kept for up to 30 s' }),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const scope = await issueAccess(req, req.params.issueId, 'telemetry:read');
      const issue = await s.issues.get(scope, req.params.issueId);
      if (!issue) throw notFound('Issue');
      const period = req.query.period ?? '14d';
      const stats = await cached(`${issue.id}:stats:${period}`, () => loadStats(scope, issue.id, periodStart(period)));
      return { data: (await withAssignees([issue]))[0]!, stats };
    },
  );

  app.get(
    '/issues/:issueId/events',
    {
      schema: {
        tags: ['issues'],
        params: IdParams('issueId'),
        description:
          'Occurrences, newest first (`order=desc`, default) or oldest first. `cursor` (a `nextCursor`, or any event\'s `cursor`) continues after that event in the chosen order: with one event\'s cursor, `desc` gives the events before it and `asc` the events after it. `tag` filters narrow them.',
        querystring: Type.Object({
          cursor: Type.Optional(Type.String({ maxLength: 500 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          order: Type.Optional(Type.Union([Type.Literal('desc'), Type.Literal('asc')])),
          tag: TagFilters,
        }),
        response: { 200: Type.Object({ data: Type.Array(ErrorEvent), nextCursor: Nullable(Type.String()) }), ...errorResponses },
      },
    },
    async (req) => {
      const scope = await issueAccess(req, req.params.issueId, 'telemetry:read');
      const page = await s.issues.events(scope, req.params.issueId, req.query.cursor, req.query.limit ?? 20, req.query.order ?? 'desc', parseTagFilters(req.query.tag));
      return { data: page.items.map(withCursor), nextCursor: page.nextCursor };
    },
  );

  app.get(
    '/issues/:issueId/tags',
    {
      schema: {
        tags: ['issues'],
        description:
          'Most common values over `period` (default 14d), among events matching the `tag` filters, of environment, release, browser, os, device, url, service, host and the events\' custom tags (`tag:<name>`, at most 12 keys): top 5 values per key, and `total`, the events with a value for the key. Kept for up to 30 s.',
        params: IdParams('issueId'),
        querystring: Type.Object({ period: Type.Optional(Period), tag: TagFilters }),
        response: {
          200: Type.Object({
            data: Type.Array(Type.Object({ key: Type.String(), total: Type.Integer(), values: Type.Array(Type.Object({ value: Type.String(), count: Type.Integer() })) })),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const scope = await issueAccess(req, req.params.issueId, 'telemetry:read');
      const period = req.query.period ?? '14d';
      const filters = parseTagFilters(req.query.tag);
      return {
        data: await cached(`${req.params.issueId}:tags:${period}:${filterKey(filters)}`, () => s.issues.tags(scope, req.params.issueId, periodStart(period), filters)),
      };
    },
  );

  app.get(
    '/issues/:issueId/events/:eventId',
    {
      schema: {
        tags: ['issues'],
        params: Type.Object({ issueId: Uuid, eventId: Uuid }),
        response: { 200: Type.Object({ data: ErrorEvent }), ...errorResponses },
      },
    },
    async (req) => {
      const scope = await issueAccess(req, req.params.issueId, 'telemetry:read');
      const e = await s.issues.event(scope, req.params.issueId, req.params.eventId);
      if (!e) throw notFound('Event');
      return { data: withCursor(e) };
    },
  );

  app.patch(
    '/issues/:issueId',
    {
      schema: {
        tags: ['issues'],
        description:
          'Change status and/or assignee. Resolved issues that occur again are reopened automatically (regression); with `inNextRelease` only when they occur in a release they were not seen in before. Ignored issues reopen after `ignoreUntil` or `ignoreForEvents` more events (ADR 0043).',
        params: IdParams('issueId'),
        body: Type.Object(PatchFields, { minProperties: 1 }),
        response: { 200: Type.Object({ data: Issue }), ...errorResponses },
      },
    },
    async (req) => {
      const scope = await issueAccess(req, req.params.issueId, 'issue:manage');
      checkPatch(req.body);
      await checkAssignee(scope.organizationId, req.body.assigneeId);
      const actor = req.principal?.kind === 'user' ? req.principal.userId : null;
      const updated = await applyPatch(scope, req.params.issueId, actor, req.body);
      if (updated === NO_RELEASE) throw new AppError('VALIDATION_FAILED', NO_RELEASE);
      if (!updated) throw notFound('Issue');
      await audit(s.prisma, req, {
        organizationId: scope.organizationId,
        action: 'issue.updated',
        targetType: 'issue',
        targetId: updated.id,
        metadata: req.body,
      });
      return { data: (await withAssignees([updated]))[0]! };
    },
  );

  app.post(
    '/projects/:projectId/issues/bulk',
    {
      schema: {
        tags: ['issues'],
        description:
          'Change the status and/or assignee of up to 100 issues of the project at once, with the same options as `PATCH /issues/{issueId}`. Issues that cannot take the change (not in the project, merged, or without release information for `inNextRelease`) are listed in `skipped`; the rest are changed.',
        params: IdParams('projectId'),
        body: Type.Object(
          { issueIds: Type.Array(Uuid, { minItems: 1, maxItems: 100 }), ...PatchFields },
          { minProperties: 2 },
        ),
        response: {
          200: Type.Object({
            data: Type.Array(Issue),
            skipped: Type.Array(Type.Object({ id: Uuid, reason: Type.String() })),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'issue:manage');
      const scope = { organizationId: project.organizationId, projectId: project.id };
      const { issueIds, ...b } = req.body;
      if (Object.keys(b).length === 0) throw new AppError('VALIDATION_FAILED', 'Give a status or an assignee');
      checkPatch(b);
      await checkAssignee(scope.organizationId, b.assigneeId);
      const actor = req.principal?.kind === 'user' ? req.principal.userId : null;
      const updated = [];
      const skipped: { id: string; reason: string }[] = [];
      for (const id of [...new Set(issueIds)]) {
        const r = await applyPatch(scope, id, actor, b);
        if (r === NO_RELEASE) skipped.push({ id, reason: 'no release information' });
        else if (!r) skipped.push({ id, reason: 'not found' });
        else updated.push(r);
      }
      if (updated.length)
        await audit(s.prisma, req, {
          organizationId: scope.organizationId,
          action: 'issue.bulk_updated',
          targetType: 'project',
          targetId: project.id,
          metadata: { ...b, issueIds: updated.map((i) => i.id) },
        });
      return { data: await withAssignees(updated), skipped };
    },
  );

  app.get(
    '/projects/:projectId/issue-environments',
    {
      schema: {
        tags: ['issues'],
        description: "Environments the project's issues were seen in, for filtering the issue list (at most 100).",
        params: IdParams('projectId'),
        response: { 200: Type.Object({ data: Type.Array(Type.String()) }), ...errorResponses },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'telemetry:read');
      return { data: await s.issues.environments({ organizationId: project.organizationId, projectId: project.id }) };
    },
  );

  app.post(
    '/projects/:projectId/issues/merge',
    {
      schema: {
        tags: ['issues'],
        description:
          'Merge issues that are the same bug into `into` (ADR 0043). Their events, counts and history are shown with it, and new events of the merged issues are counted there. Merging cannot be undone.',
        params: IdParams('projectId'),
        body: Type.Object({ into: Uuid, issueIds: Type.Array(Uuid, { minItems: 1, maxItems: 50 }) }),
        response: { 200: Type.Object({ data: Issue }), ...errorResponses },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'issue:manage');
      const scope = { organizationId: project.organizationId, projectId: project.id };
      const sources = req.body.issueIds.filter((id) => id !== req.body.into);
      if (!sources.length) throw new AppError('VALIDATION_FAILED', 'Choose at least one other issue to merge');
      const actor = req.principal?.kind === 'user' ? req.principal.userId : null;
      const merged = await s.issues.merge(scope, req.body.into, sources, actor);
      if (!merged) throw notFound('Issue');
      forgetIssue(merged.id);
      await audit(s.prisma, req, {
        organizationId: scope.organizationId,
        action: 'issue.merged',
        targetType: 'issue',
        targetId: merged.id,
        metadata: { issueIds: sources },
      });
      return { data: (await withAssignees([merged]))[0]! };
    },
  );

  app.get(
    '/projects/:projectId/issue-owners',
    {
      schema: {
        tags: ['issues'],
        description: 'Ownership rules: the first rule matching a new issue assigns it (ADR 0044).',
        params: IdParams('projectId'),
        response: { 200: Type.Object({ data: Type.Array(Type.Object({ ...OwnerRule.properties, assignee: Person })) }), ...errorResponses },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'telemetry:read');
      const rules = await s.prisma.issueOwnerRule.findMany({
        where: { projectId: project.id },
        orderBy: { position: 'asc' },
        include: { assignee: { select: { id: true, name: true, email: true } } },
      });
      return { data: rules.map((r) => ({ matchOn: r.matchOn as OwnerMatch, pattern: r.pattern, assigneeId: r.assigneeId, assignee: r.assignee })) };
    },
  );

  app.put(
    '/projects/:projectId/issue-owners',
    {
      schema: {
        tags: ['issues'],
        description: 'Replace the ownership rules, in order. Assignees must be members of the organization. Applies to issues created from now on.',
        params: IdParams('projectId'),
        body: Type.Object({ rules: Type.Array(OwnerRule, { maxItems: 50 }) }),
        response: { 200: Type.Object({ data: Type.Array(Type.Object({ ...OwnerRule.properties, assignee: Person })) }), ...errorResponses },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'project:manage');
      const ids = [...new Set(req.body.rules.map((r) => r.assigneeId))];
      const members = await s.prisma.membership.findMany({
        where: { organizationId: project.organizationId, userId: { in: ids } },
        include: { user: { select: { id: true, name: true, email: true } } },
      });
      const byId = new Map(members.map((m) => [m.userId, m.user]));
      if (ids.some((id) => !byId.has(id))) throw new AppError('VALIDATION_FAILED', 'Every assignee must be a member of this organization');
      const rules = req.body.rules.map((r) => ({ ...r, pattern: r.pattern.trim() }));
      if (rules.some((r) => !r.pattern)) throw new AppError('VALIDATION_FAILED', 'A pattern may not be empty');
      await s.prisma.$transaction([
        s.prisma.issueOwnerRule.deleteMany({ where: { projectId: project.id } }),
        s.prisma.issueOwnerRule.createMany({ data: rules.map((r, position) => ({ projectId: project.id, position, ...r })) }),
      ]);
      await audit(s.prisma, req, {
        organizationId: project.organizationId,
        action: 'project.issue_owners_updated',
        targetType: 'project',
        targetId: project.id,
        metadata: { rules: rules.length },
      });
      return { data: rules.map((r) => ({ ...r, assignee: byId.get(r.assigneeId)! })) };
    },
  );

  app.get(
    '/issues/:issueId/activity',
    {
      schema: {
        tags: ['issues'],
        params: IdParams('issueId'),
        response: { 200: Type.Object({ data: Type.Array(Activity) }), ...errorResponses },
      },
    },
    async (req) => {
      const scope = await issueAccess(req, req.params.issueId, 'telemetry:read');
      const items = await s.issues.activity(scope, req.params.issueId);
      const map = await people(items.map((a) => a.userId));
      return { data: items.map(({ userId, ...a }) => ({ ...a, user: userId ? (map.get(userId) ?? null) : null })) };
    },
  );

  app.post(
    '/issues/:issueId/comments',
    {
      schema: {
        tags: ['issues'],
        params: IdParams('issueId'),
        body: Type.Object({ text: Type.String({ minLength: 1, maxLength: 10_000 }) }),
        response: { 201: Type.Object({ data: Activity }), ...errorResponses },
      },
    },
    async (req, reply) => {
      const scope = await issueAccess(req, req.params.issueId, 'issue:manage');
      if (req.principal?.kind !== 'user') throw new AppError('FORBIDDEN', 'Only users can comment');
      const a = await s.issues.comment(scope, req.params.issueId, req.principal.userId, req.body.text);
      const map = await people([a.userId]);
      const { userId, ...rest } = a;
      return reply.code(201).send({ data: { ...rest, user: userId ? (map.get(userId) ?? null) : null } });
    },
  );
}
