import { Type, type Static } from '@fastify/type-provider-typebox';
import {
  AppError,
  NOTICE_IMPACTS,
  NOTICE_STATUSES,
  STATUS_SLUG_PATTERN,
  componentStatus,
  isReservedStatusSlug,
  notFound,
  overallStatus,
  type ActiveNotice,
  type NoticeImpact,
} from '@moooni/shared';
import type { MaintenanceWindow, StatusNotice, StatusNoticeUpdate, StatusPage } from '@moooni/database';
import { appliesTo, occurrences } from '@moooni/uptime';
import type { App, Services } from '../types.ts';
import { DateTime, IdParams, Nullable, Uuid, errorResponses } from '../schemas.ts';
import { projectAccess } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';
import { perAddressLimit } from '../services/rate-limits.ts';
import { publicBranding, type BrandingService } from '../services/branding.ts';
import { maintenanceByMonitor } from './uptime.ts';

const DAY = 86_400_000;
/** Days of history in the bars and the uptime figure. */
export const STATUS_DAYS = 90;
const RECENT_NOTICE_DAYS = 14;
const UPCOMING_MAINTENANCE_DAYS = 7;
const CACHE_MS = 30_000;

const Component = Type.Object({ monitorId: Uuid, name: Type.Optional(Type.String({ maxLength: 120 })) });
type ComponentRow = Static<typeof Component>;
const PageBody = Type.Object({
  slug: Type.String({ pattern: STATUS_SLUG_PATTERN }),
  title: Type.String({ minLength: 1, maxLength: 120 }),
  description: Type.Optional(Nullable(Type.String({ maxLength: 1000 }))),
  published: Type.Boolean(),
  components: Type.Array(Component, { maxItems: 50 }),
});
const PageSchema = Type.Object({
  id: Uuid,
  projectId: Uuid,
  slug: Type.String(),
  title: Type.String(),
  description: Nullable(Type.String()),
  published: Type.Boolean(),
  components: Type.Array(Type.Object({ monitorId: Uuid, name: Type.String() })),
  path: Type.String(),
  updatedAt: DateTime,
});
const Impact = Type.Union(NOTICE_IMPACTS.map((i) => Type.Literal(i)));
const NoticeStatus = Type.Union(NOTICE_STATUSES.map((i) => Type.Literal(i)));
const Update = Type.Object({ status: Type.String(), message: Type.String(), createdAt: DateTime });
const NoticeSchema = Type.Object({
  id: Uuid,
  title: Type.String(),
  impact: Type.String(),
  status: Type.String(),
  monitorIds: Type.Array(Type.String()),
  createdAt: DateTime,
  resolvedAt: Nullable(DateTime),
  updates: Type.Array(Update),
});

const PublicNotice = Type.Object({
  title: Type.String(),
  impact: Type.String(),
  status: Type.String(),
  components: Type.Array(Type.String()),
  createdAt: DateTime,
  resolvedAt: Nullable(DateTime),
  updates: Type.Array(Update),
});
const PublicStatus = Type.Object({
  title: Type.String(),
  description: Nullable(Type.String()),
  status: Type.String(),
  generatedAt: DateTime,
  days: Type.Integer(),
  components: Type.Array(
    Type.Object({
      name: Type.String(),
      status: Type.String(),
      uptimePct: Nullable(Type.Number()),
      history: Type.Array(Type.Object({ day: Type.String(), uptimePct: Nullable(Type.Number()), downtimeSec: Type.Integer(), outages: Type.Integer() })),
    }),
  ),
  activeNotices: Type.Array(PublicNotice),
  recentNotices: Type.Array(PublicNotice),
  maintenance: Type.Array(Type.Object({ name: Type.String(), startsAt: DateTime, endsAt: DateTime, active: Type.Boolean(), components: Type.Array(Type.String()) })),
  poweredBy: Nullable(Type.String()),
});
type PublicStatusT = Static<typeof PublicStatus>;

type NoticeWithUpdates = StatusNotice & { updates: StatusNoticeUpdate[] };
const components = (p: StatusPage) => p.components as unknown as ComponentRow[];

const presentNotice = (n: NoticeWithUpdates) => ({
  id: n.id,
  title: n.title,
  impact: n.impact,
  status: n.status,
  monitorIds: n.monitorIds,
  createdAt: n.createdAt.toISOString(),
  resolvedAt: n.resolvedAt?.toISOString() ?? null,
  // Newest first, as a status page reads.
  updates: [...n.updates].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).map((u) => ({ status: u.status, message: u.message, createdAt: u.createdAt.toISOString() })),
});

/** The occurrence of a maintenance window under way at `now`, or else the next one starting before `horizon`. */
export function nextOccurrence(w: Pick<MaintenanceWindow, 'startsAt' | 'endsAt' | 'recurrence'>, now: Date, horizon: Date): { from: Date; to: Date; active: boolean } | null {
  const start = w.startsAt.getTime();
  const len = w.endsAt.getTime() - start;
  if (len <= 0) return null;
  const period = w.recurrence === 'daily' ? DAY : w.recurrence === 'weekly' ? 7 * DAY : 0;
  let a = start;
  if (period && now.getTime() > start) {
    a = start + Math.floor((now.getTime() - start) / period) * period;
    if (a + len <= now.getTime()) a += period;
  }
  if (a + len <= now.getTime() || a >= horizon.getTime()) return null;
  return { from: new Date(a), to: new Date(a + len), active: a <= now.getTime() };
}

/** Public status pages: configuration and notices for the team, and the unauthenticated page (ADR 0045). */
export async function statusPageRoutes(app: App, s: Services, brand: BrandingService): Promise<void> {
  const publicLimit = perAddressLimit(s.limiter, 'status-page', 120, 60);
  const cache = new Map<string, { at: number; body: PublicStatusT }>();
  const forget = (slug: string) => cache.delete(slug);

  const present = (p: StatusPage, names: Map<string, string>) => ({
    id: p.id,
    projectId: p.projectId,
    slug: p.slug,
    title: p.title,
    description: p.description,
    published: p.published,
    components: components(p).map((c) => ({ monitorId: c.monitorId, name: c.name?.trim() || names.get(c.monitorId) || 'Check' })),
    path: `/status/${p.slug}`,
    updatedAt: p.updatedAt.toISOString(),
  });
  const monitorNames = async (projectId: string) =>
    new Map((await s.prisma.uptimeMonitor.findMany({ where: { projectId }, select: { id: true, name: true } })).map((m) => [m.id, m.name]));

  const pageOf = async (projectId: string) => {
    const page = await s.prisma.statusPage.findUnique({ where: { projectId } });
    if (!page) throw notFound('Status page');
    return page;
  };

  app.get(
    '/projects/:projectId/status-page',
    {
      schema: {
        tags: ['status-pages'],
        description: "The project's public status page settings, or null when it has none.",
        params: IdParams('projectId'),
        response: { 200: Type.Object({ data: Nullable(PageSchema) }), ...errorResponses },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'telemetry:read');
      const page = await s.prisma.statusPage.findUnique({ where: { projectId: project.id } });
      return { data: page ? present(page, await monitorNames(project.id)) : null };
    },
  );

  app.put(
    '/projects/:projectId/status-page',
    {
      schema: {
        tags: ['status-pages'],
        description:
          'Create or replace the status page. While published it is public, without sign-in, at /status/<slug>, showing only the listed checks (under the names given here), the notices and the maintenance windows that cover them.',
        params: IdParams('projectId'),
        body: PageBody,
        response: { 200: Type.Object({ data: PageSchema }), ...errorResponses, 409: errorResponses[400] },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'project:manage');
      const b = req.body;
      if (isReservedStatusSlug(b.slug)) throw new AppError('VALIDATION_FAILED', 'This address is reserved, choose another');
      const ids = b.components.map((c) => c.monitorId);
      if (new Set(ids).size !== ids.length) throw new AppError('VALIDATION_FAILED', 'Each check can be listed once');
      const names = await monitorNames(project.id);
      if (ids.some((id) => !names.has(id))) throw new AppError('VALIDATION_FAILED', 'Every check must be an uptime check of this project');
      const before = await s.prisma.statusPage.findUnique({ where: { projectId: project.id } });
      const data = {
        slug: b.slug,
        title: b.title.trim(),
        description: b.description?.trim() || null,
        published: b.published,
        components: b.components.map((c) => ({ monitorId: c.monitorId, ...(c.name?.trim() ? { name: c.name.trim() } : {}) })),
      };
      let page: StatusPage;
      try {
        page = await s.prisma.statusPage.upsert({
          where: { projectId: project.id },
          create: { organizationId: project.organizationId, projectId: project.id, ...data },
          update: data,
        });
      } catch (err) {
        if ((err as { code?: string }).code === 'P2002') throw new AppError('CONFLICT', 'This address is already used by another status page');
        throw err;
      }
      if (before) forget(before.slug);
      forget(page.slug);
      await audit(s.prisma, req, {
        organizationId: project.organizationId,
        action: 'project.status_page_updated',
        targetType: 'project',
        targetId: project.id,
        metadata: { slug: page.slug, published: page.published, checks: ids.length, wasPublished: before?.published ?? false },
      });
      return { data: present(page, names) };
    },
  );

  app.delete(
    '/projects/:projectId/status-page',
    {
      schema: {
        tags: ['status-pages'],
        description: 'Delete the status page with its notices. Its address becomes free.',
        params: IdParams('projectId'),
        response: { 204: Type.Null(), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'project:manage');
      const page = await pageOf(project.id);
      await s.prisma.statusPage.delete({ where: { id: page.id } });
      forget(page.slug);
      await audit(s.prisma, req, { organizationId: project.organizationId, action: 'project.status_page_deleted', targetType: 'project', targetId: project.id, metadata: { slug: page.slug } });
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/projects/:projectId/status-page/notices',
    {
      schema: {
        tags: ['status-pages'],
        description: 'Notices on the status page, newest first (open ones and the last 50 resolved).',
        params: IdParams('projectId'),
        response: { 200: Type.Object({ data: Type.Array(NoticeSchema) }), ...errorResponses },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'telemetry:read');
      const page = await pageOf(project.id);
      const [open, resolved] = await Promise.all([
        s.prisma.statusNotice.findMany({ where: { statusPageId: page.id, resolvedAt: null }, include: { updates: true }, orderBy: { createdAt: 'desc' } }),
        s.prisma.statusNotice.findMany({ where: { statusPageId: page.id, resolvedAt: { not: null } }, include: { updates: true }, orderBy: { createdAt: 'desc' }, take: 50 }),
      ]);
      return { data: [...open, ...resolved].map(presentNotice) };
    },
  );

  const NoticeBody = Type.Object({
    title: Type.String({ minLength: 1, maxLength: 200 }),
    impact: Impact,
    status: NoticeStatus,
    message: Type.String({ minLength: 1, maxLength: 5000 }),
    monitorIds: Type.Optional(Type.Array(Uuid, { maxItems: 50 })),
  });
  const checkAffected = (page: StatusPage, ids: string[]) => {
    const listed = new Set(components(page).map((c) => c.monitorId));
    if (ids.some((id) => !listed.has(id))) throw new AppError('VALIDATION_FAILED', 'Affected checks must be shown on the status page');
  };

  app.post(
    '/projects/:projectId/status-page/notices',
    {
      schema: {
        tags: ['status-pages'],
        description: 'Post a notice (incident or announcement) with its first update. Shown at once if the page is published.',
        params: IdParams('projectId'),
        body: NoticeBody,
        response: { 201: Type.Object({ data: NoticeSchema }), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'alert:manage');
      const page = await pageOf(project.id);
      const b = req.body;
      const monitorIds = [...new Set(b.monitorIds ?? [])];
      checkAffected(page, monitorIds);
      const actor = req.principal?.kind === 'user' ? req.principal.userId : null;
      const now = new Date();
      const notice = await s.prisma.statusNotice.create({
        data: {
          statusPageId: page.id,
          title: b.title.trim(),
          impact: b.impact,
          status: b.status,
          monitorIds,
          createdAt: now,
          resolvedAt: b.status === 'resolved' ? now : null,
          updates: { create: { status: b.status, message: b.message.trim(), createdById: actor, createdAt: now } },
        },
        include: { updates: true },
      });
      forget(page.slug);
      await audit(s.prisma, req, { organizationId: project.organizationId, action: 'status_notice.created', targetType: 'status_notice', targetId: notice.id, metadata: { title: notice.title, impact: notice.impact } });
      return reply.code(201).send({ data: presentNotice(notice) });
    },
  );

  const NoticeParams = Type.Object({ projectId: Uuid, noticeId: Uuid });
  const loadNotice = async (projectId: string, noticeId: string) => {
    const page = await pageOf(projectId);
    const notice = await s.prisma.statusNotice.findUnique({ where: { id: noticeId } });
    if (!notice || notice.statusPageId !== page.id) throw notFound('Notice');
    return { page, notice };
  };

  app.post(
    '/projects/:projectId/status-page/notices/:noticeId/updates',
    {
      schema: {
        tags: ['status-pages'],
        description: 'Add an update to a notice. Status resolved closes it; a later update with another status reopens it.',
        params: NoticeParams,
        body: Type.Object({ status: NoticeStatus, message: Type.String({ minLength: 1, maxLength: 5000 }), impact: Type.Optional(Impact) }),
        response: { 201: Type.Object({ data: NoticeSchema }), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'alert:manage');
      const { page, notice } = await loadNotice(project.id, req.params.noticeId);
      const b = req.body;
      const actor = req.principal?.kind === 'user' ? req.principal.userId : null;
      const now = new Date();
      const updated = await s.prisma.statusNotice.update({
        where: { id: notice.id },
        data: {
          status: b.status,
          impact: b.impact ?? notice.impact,
          resolvedAt: b.status === 'resolved' ? (notice.resolvedAt ?? now) : null,
          updates: { create: { status: b.status, message: b.message.trim(), createdById: actor, createdAt: now } },
        },
        include: { updates: true },
      });
      forget(page.slug);
      await audit(s.prisma, req, { organizationId: project.organizationId, action: 'status_notice.updated', targetType: 'status_notice', targetId: notice.id, metadata: { status: b.status } });
      return reply.code(201).send({ data: presentNotice(updated) });
    },
  );

  app.delete(
    '/projects/:projectId/status-page/notices/:noticeId',
    {
      schema: {
        tags: ['status-pages'],
        description: 'Delete a notice and its updates (for one posted by mistake; resolve real incidents instead).',
        params: NoticeParams,
        response: { 204: Type.Null(), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'alert:manage');
      const { page, notice } = await loadNotice(project.id, req.params.noticeId);
      await s.prisma.statusNotice.delete({ where: { id: notice.id } });
      forget(page.slug);
      await audit(s.prisma, req, { organizationId: project.organizationId, action: 'status_notice.deleted', targetType: 'status_notice', targetId: notice.id, metadata: { title: notice.title } });
      return reply.code(204).send(null);
    },
  );

  /** Everything a visitor sees. Nothing internal leaves: no monitor ids, targets, errors, people or internal incidents. */
  async function build(page: StatusPage): Promise<PublicStatusT> {
    const rows = components(page);
    const ids = rows.map((c) => c.monitorId);
    const scope = { organizationId: page.organizationId, projectId: page.projectId };
    const now = new Date();
    const fromDay = new Date(Math.floor(now.getTime() / DAY) * DAY - (STATUS_DAYS - 1) * DAY);
    const [monitors, windows, notices, recent] = await Promise.all([
      s.prisma.uptimeMonitor.findMany({ where: { id: { in: ids }, projectId: page.projectId } }),
      s.prisma.maintenanceWindow.findMany({ where: { projectId: page.projectId } }),
      s.prisma.statusNotice.findMany({ where: { statusPageId: page.id, resolvedAt: null }, include: { updates: true }, orderBy: { createdAt: 'desc' } }),
      s.prisma.statusNotice.findMany({
        where: { statusPageId: page.id, resolvedAt: { gte: new Date(now.getTime() - RECENT_NOTICE_DAYS * DAY) } },
        include: { updates: true },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
    ]);
    const byId = new Map(monitors.map((m) => [m.id, m]));
    // A check deleted since the page was saved simply drops off.
    const shown = rows.filter((c) => byId.has(c.monitorId));
    const shownIds = shown.map((c) => c.monitorId);
    const nameOf = new Map(shown.map((c) => [c.monitorId, c.name?.trim() || byId.get(c.monitorId)!.name]));
    const daily = await s.uptime.dailyUptime(scope, shownIds, fromDay, maintenanceByMonitor(windows, shownIds, fromDay, now));
    const active: ActiveNotice[] = notices.map((n) => ({ impact: n.impact as NoticeImpact, monitorIds: n.monitorIds.filter((id) => nameOf.has(id)) }));
    const live = (m: { id: string }) => windows.some((w) => appliesTo(w, { monitorId: m.id }) && occurrences(w, now, new Date(now.getTime() + 1)).length > 0);

    const comps = shown.map((c) => {
      const m = byId.get(c.monitorId)!;
      const history = (daily.get(m.id) ?? []).map((d) => ({ day: d.day, uptimePct: d.uptimePct, downtimeSec: d.downtimeSec, outages: d.outages }));
      const obs = (daily.get(m.id) ?? []).reduce((n, d) => n + d.observedSec, 0);
      const down = (daily.get(m.id) ?? []).reduce((n, d) => n + d.downtimeSec, 0);
      return {
        name: nameOf.get(m.id)!,
        status: componentStatus(m.id, m.status, m.enabled, live(m), active),
        uptimePct: obs > 0 ? Math.round(((obs - down) / obs) * 1e6) / 1e4 : null,
        history,
      };
    });

    const horizon = new Date(now.getTime() + UPCOMING_MAINTENANCE_DAYS * DAY);
    const maintenance = windows
      .map((w) => {
        const covered = shownIds.filter((id) => appliesTo(w, { monitorId: id }));
        if (!covered.length) return null;
        const occ = nextOccurrence(w, now, horizon);
        if (!occ) return null;
        // A window for the whole project lists no components ("all").
        const all = !w.monitorIds.length && !w.hostIds.length;
        return { name: w.name, startsAt: occ.from.toISOString(), endsAt: occ.to.toISOString(), active: occ.active, components: all ? [] : covered.map((id) => nameOf.get(id)!) };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => a.startsAt.localeCompare(b.startsAt));

    const pub = (n: NoticeWithUpdates) => {
      const { id: _id, monitorIds, ...rest } = presentNotice(n);
      return { ...rest, components: monitorIds.filter((id) => nameOf.has(id)).map((id) => nameOf.get(id)!) };
    };
    const b = publicBranding(await brand.get());
    return {
      title: page.title,
      description: page.description,
      status: overallStatus(comps.map((c) => c.status), active),
      generatedAt: now.toISOString(),
      days: STATUS_DAYS,
      components: comps,
      activeNotices: notices.map(pub),
      recentNotices: recent.map(pub),
      maintenance,
      poweredBy: b.showPoweredBy ? b.productName : null,
    };
  }

  app.get(
    '/public/status/:slug',
    {
      config: { public: true },
      schema: {
        tags: ['status-pages'],
        description: `A published status page (no sign-in): overall status, each listed check with ${STATUS_DAYS} days of daily uptime, open and recent notices, and current or upcoming maintenance. Cached for 30 seconds.`,
        params: Type.Object({ slug: Type.String({ maxLength: 60 }) }),
        response: { 200: PublicStatus, ...errorResponses, 429: errorResponses[400] },
      },
    },
    async (req, reply) => {
      if (await publicLimit(req)) throw new AppError('RATE_LIMITED', 'Too many requests, try again in a minute', { retryAfterSec: 30 });
      const slug = req.params.slug.toLowerCase();
      const hit = cache.get(slug);
      // The browser always asks again; the server's own cache (cleared on every change) carries the load.
      reply.header('cache-control', 'no-cache');
      if (hit && Date.now() - hit.at < CACHE_MS) return hit.body;
      const page = await s.prisma.statusPage.findUnique({ where: { slug } });
      // Unpublished and missing pages are indistinguishable.
      if (!page || !page.published) {
        cache.delete(slug);
        throw notFound('Status page');
      }
      const body = await build(page);
      if (cache.size > 1000) cache.clear();
      cache.set(slug, { at: Date.now(), body });
      return body;
    },
  );
}
