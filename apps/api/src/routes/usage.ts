import { Type } from '@fastify/type-provider-typebox';
import type { App, Services } from '../types.ts';
import { IdParams, Nullable, Uuid, errorResponses } from '../schemas.ts';
import { orgScope } from '../plugins/auth.ts';

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const monthStartDay = (ms: number) => `${day(ms).slice(0, 8)}01`;

/** Usage metering for organization members (ADR 0026). */
export async function usageRoutes(app: App, s: Services): Promise<void> {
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
