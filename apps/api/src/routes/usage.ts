import { Type } from '@fastify/type-provider-typebox';
import { AppError, monthRange, summarizeUsage, toCsv } from '@moooni/shared';
import type { FastifyReply } from 'fastify';
import type { App, Services } from '../types.ts';
import { IdParams, Nullable, Uuid, errorResponses } from '../schemas.ts';
import { orgScope, requireSuperAdmin } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';
import { notFound } from '../util.ts';

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const monthStartDay = (ms: number) => `${day(ms).slice(0, 8)}01`;

/** Usage metering for organization members (ADR 0026). */
const Counts = Type.Record(Type.String(), Type.Integer());
const MonthQuery = Type.Object({ month: Type.Optional(Type.String({ pattern: '^\\d{4}-(0[1-9]|1[0-2])$', description: 'YYYY-MM (UTC); defaults to the current month' })) });
const OrgReport = Type.Object({
  month: Type.String(),
  from: Type.String(),
  to: Type.String(),
  events: Type.Integer(),
  byEventType: Counts,
  monthlyEventQuota: Nullable(Type.Integer()),
  projects: Type.Array(Type.Object({ projectId: Uuid, projectName: Nullable(Type.String()), events: Type.Integer(), byEventType: Counts })),
  daily: Type.Array(Type.Object({ day: Type.String(), events: Type.Integer() })),
});
const PlatformReport = Type.Object({
  month: Type.String(),
  from: Type.String(),
  to: Type.String(),
  events: Type.Integer(),
  organizations: Type.Array(
    Type.Object({ organizationId: Uuid, name: Type.String(), slug: Type.String(), events: Type.Integer(), byEventType: Counts, monthlyEventQuota: Nullable(Type.Integer()), suspended: Type.Boolean() }),
  ),
});
const BillingReportSchema = Type.Object({
  id: Uuid,
  organizationId: Uuid,
  organizationName: Type.String(),
  period: Type.String(),
  status: Type.Union([Type.Literal('pending'), Type.Literal('sent'), Type.Literal('failed')]),
  attempts: Type.Integer(),
  lastError: Nullable(Type.String()),
  nextAttemptAt: Type.String({ format: 'date-time' }),
  sentAt: Nullable(Type.String({ format: 'date-time' })),
  createdAt: Type.String({ format: 'date-time' }),
});

function rangeOf(month: string | undefined) {
  const m = month ?? day(Date.now()).slice(0, 7);
  const r = monthRange(m);
  if (!r) throw new AppError('VALIDATION_FAILED', 'month must be YYYY-MM');
  return { month: m, ...r };
}
const csv = (reply: FastifyReply, name: string, body: string) =>
  reply.type('text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${name}"`).header('cache-control', 'no-store').send(body);

/** Usage metering for organization members (ADR 0026); monthly reports and billing deliveries (ADR 0032). */
export async function usageRoutes(app: App, s: Services): Promise<void> {
  /** One organization's month, limited to the caller's projects. */
  async function orgReport(req: Parameters<typeof orgScope>[0], orgId: string, month: string | undefined) {
    const scope = await orgScope(req, s, orgId, 'org:read');
    const r = rangeOf(month);
    const [org, rows, projects] = await Promise.all([
      s.prisma.organization.findUniqueOrThrow({ where: { id: orgId }, select: { monthlyEventQuota: true, slug: true } }),
      s.usage.daily(orgId, r.from, r.to),
      s.prisma.project.findMany({ where: { organizationId: orgId }, select: { id: true, name: true } }),
    ]);
    const names = new Map(projects.map((p) => [p.id, p.name]));
    const visible = rows.filter((x) => scope.inScope(x.projectId));
    const sum = summarizeUsage(visible);
    return {
      slug: org.slug,
      rows: visible.map((x) => ({ ...x, projectName: names.get(x.projectId) ?? null })),
      report: {
        ...r,
        events: sum.events,
        byEventType: sum.byEventType,
        monthlyEventQuota: org.monthlyEventQuota === null ? null : Number(org.monthlyEventQuota),
        projects: sum.projects.map((p) => ({ ...p, projectName: names.get(p.projectId) ?? null })),
        daily: sum.daily,
      },
    };
  }

  app.get(
    '/organizations/:orgId/usage/report',
    { schema: { tags: ['organizations'], description: 'Monthly usage report: totals by event type, project and day (UTC).', params: IdParams('orgId'), querystring: MonthQuery, response: { 200: Type.Object({ data: OrgReport }), ...errorResponses } } },
    async (req) => ({ data: (await orgReport(req, req.params.orgId, req.query.month)).report }),
  );
  app.get(
    '/organizations/:orgId/usage/report.csv',
    { schema: { tags: ['organizations'], description: 'Monthly usage report as CSV: one row per day, project and event type.', params: IdParams('orgId'), querystring: MonthQuery } },
    async (req, reply) => {
      const { slug, rows, report } = await orgReport(req, req.params.orgId, req.query.month);
      return csv(reply, `usage-${slug}-${report.month}.csv`, toCsv(['day', 'project_id', 'project_name', 'event_type', 'events'], rows.map((x) => [x.day, x.projectId, x.projectName, x.eventType, x.events])));
    },
  );

  async function platformReport(month: string | undefined) {
    const r = rangeOf(month);
    const [rows, orgs] = await Promise.all([
      s.usage.byOrganization(r.from, r.to),
      s.prisma.organization.findMany({ select: { id: true, name: true, slug: true, monthlyEventQuota: true, suspendedAt: true }, orderBy: { name: 'asc' } }),
    ]);
    const by = new Map<string, Record<string, number>>();
    for (const x of rows) by.set(x.organizationId, { ...by.get(x.organizationId), [x.eventType]: x.events });
    const organizations = orgs
      .map((o) => {
        const byEventType = by.get(o.id) ?? {};
        return {
          organizationId: o.id,
          name: o.name,
          slug: o.slug,
          events: Object.values(byEventType).reduce((a, b) => a + b, 0),
          byEventType,
          monthlyEventQuota: o.monthlyEventQuota === null ? null : Number(o.monthlyEventQuota),
          suspended: o.suspendedAt !== null,
        };
      })
      .sort((a, b) => b.events - a.events || a.name.localeCompare(b.name));
    return { ...r, events: organizations.reduce((a, o) => a + o.events, 0), organizations };
  }

  app.get(
    '/admin/usage/report',
    { schema: { tags: ['admin'], description: 'Monthly usage of every organization (super administrators).', querystring: MonthQuery, response: { 200: Type.Object({ data: PlatformReport }), ...errorResponses } } },
    async (req) => {
      requireSuperAdmin(req);
      return { data: await platformReport(req.query.month) };
    },
  );
  app.get(
    '/admin/usage/report.csv',
    { schema: { tags: ['admin'], description: 'Monthly usage of every organization as CSV (super administrators).', querystring: MonthQuery } },
    async (req, reply) => {
      requireSuperAdmin(req);
      const r = await platformReport(req.query.month);
      const types = [...new Set(r.organizations.flatMap((o) => Object.keys(o.byEventType)))].sort();
      return csv(
        reply,
        `usage-${r.month}.csv`,
        toCsv(
          ['organization_id', 'organization', 'slug', 'events', ...types.map((t) => `events_${t.toLowerCase()}`), 'monthly_event_quota', 'suspended'],
          r.organizations.map((o) => [o.organizationId, o.name, o.slug, o.events, ...types.map((t) => o.byEventType[t] ?? 0), o.monthlyEventQuota, o.suspended ? 'yes' : 'no']),
        ),
      );
    },
  );

  // ---- billing hook deliveries (ADR 0032) ---------------------------------------------------------------------
  app.get(
    '/admin/billing',
    {
      schema: {
        tags: ['admin'],
        description: 'Billing hook status and the latest monthly report deliveries (super administrators).',
        querystring: Type.Object({ status: Type.Optional(Type.Union([Type.Literal('pending'), Type.Literal('sent'), Type.Literal('failed')])) }),
        response: { 200: Type.Object({ configured: Type.Boolean(), endpoint: Nullable(Type.String()), data: Type.Array(BillingReportSchema) }), ...errorResponses },
      },
    },
    async (req) => {
      requireSuperAdmin(req);
      const rows = await s.prisma.billingReport.findMany({
        where: req.query.status ? { status: req.query.status } : {},
        orderBy: [{ period: 'desc' }, { createdAt: 'desc' }],
        take: 200,
        include: { organization: { select: { name: true } } },
      });
      const url = s.config.billing?.webhookUrl;
      return {
        configured: Boolean(url),
        // Origin only: the path or query may carry a token.
        endpoint: url ? new URL(url).origin : null,
        data: rows.map((r) => ({
          id: r.id,
          organizationId: r.organizationId,
          organizationName: r.organization.name,
          period: r.period,
          status: r.status as 'pending' | 'sent' | 'failed',
          attempts: r.attempts,
          lastError: r.lastError,
          nextAttemptAt: r.nextAttemptAt.toISOString(),
          sentAt: r.sentAt?.toISOString() ?? null,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    },
  );
  app.post(
    '/admin/billing/reports/:reportId/resend',
    { schema: { tags: ['admin'], description: 'Send a report again (the same payload and delivery id, so receivers can deduplicate).', params: IdParams('reportId'), response: { 204: Type.Null(), ...errorResponses } } },
    async (req, reply) => {
      requireSuperAdmin(req);
      const r = await s.prisma.billingReport.updateMany({ where: { id: req.params.reportId }, data: { status: 'pending', attempts: 0, nextAttemptAt: new Date(), lastError: null } });
      if (r.count === 0) throw notFound('Billing report');
      await audit(s.prisma, req, { organizationId: null, action: 'platform.billing_report_resent', targetType: 'billing_report', targetId: req.params.reportId });
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/organizations/:orgId/usage',
    {
      schema: {
        tags: ['organizations'],
        description: 'Accepted events: this calendar month (UTC) against the quota, and per day, project and event type.',
        params: IdParams('orgId'),
        querystring: Type.Object({ days: Type.Optional(Type.Integer({ minimum: 1, maximum: 400 })) }),
        response: {
          200: Type.Object({
            data: Type.Object({
              month: Type.String(),
              monthToDate: Type.Integer(),
              monthlyEventQuota: Nullable(Type.Integer()),
              suspended: Type.Boolean(),
              suspendedReason: Nullable(Type.String()),
              daily: Type.Array(
                Type.Object({ day: Type.String(), projectId: Uuid, projectName: Nullable(Type.String()), eventType: Type.String(), events: Type.Integer() }),
              ),
            }),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const orgId = req.params.orgId;
      const scope = await orgScope(req, s, orgId, 'org:read');
      const now = Date.now();
      const days = req.query.days ?? 30;
      const [org, mtd, daily, projects] = await Promise.all([
        s.prisma.organization.findUniqueOrThrow({ where: { id: orgId }, select: { monthlyEventQuota: true, suspendedAt: true, suspendedReason: true } }),
        s.usage.totals([orgId], monthStartDay(now), day(now)),
        s.usage.daily(orgId, day(now - (days - 1) * 86_400_000), day(now)),
        s.prisma.project.findMany({ where: { organizationId: orgId }, select: { id: true, name: true } }),
      ]);
      const names = new Map(projects.map((p) => [p.id, p.name]));
      return {
        data: {
          month: day(now).slice(0, 7),
          monthToDate: mtd.get(orgId) ?? 0,
          monthlyEventQuota: org.monthlyEventQuota === null ? null : Number(org.monthlyEventQuota),
          suspended: org.suspendedAt !== null,
          suspendedReason: org.suspendedReason,
          // Deleted projects keep their usage (it counted toward the month); their name is null.
          daily: daily.filter((r) => scope.inScope(r.projectId)).map((r) => ({ day: r.day, projectId: r.projectId, projectName: names.get(r.projectId) ?? null, eventType: r.eventType, events: r.events })),
        },
      };
    },
  );
}
