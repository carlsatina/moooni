import { Type } from '@fastify/type-provider-typebox';
import { RETENTION_CATEGORIES, effectiveRetention, parseRetention, platformRetention, type RetentionOverrides } from '@moooni/shared';
import type { App, Services } from '../types.ts';
import { IdParams, errorResponses } from '../schemas.ts';
import { orgAccess, projectAccess } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';
import { AppError } from '../util.ts';

const Days = Type.Integer({ minimum: 1, maximum: 3650 });
const Overrides = Type.Object(Object.fromEntries(RETENTION_CATEGORIES.map((c) => [c, Type.Optional(Days)])) as Record<(typeof RETENTION_CATEGORIES)[number], ReturnType<typeof Type.Optional<typeof Days>>>, {
  description: 'Days per data category; an absent category inherits (project → organization → platform).',
});
const Full = Type.Object(Object.fromEntries(RETENTION_CATEGORIES.map((c) => [c, Days])) as Record<(typeof RETENTION_CATEGORIES)[number], typeof Days>);
const Reply = Type.Object({
  data: Type.Object({
    platform: Full,
    organization: Overrides,
    project: Type.Optional(Overrides),
    effective: Full,
  }),
});

/** Per-organization and per-project retention of raw telemetry (ADR 0027). */
export async function retentionRoutes(app: App, s: Services): Promise<void> {
  const platform = platformRetention(s.config.retention);
  const check = (o: RetentionOverrides) => {
    const over = RETENTION_CATEGORIES.filter((c) => o[c] !== undefined && o[c]! > platform[c]);
    if (over.length)
      throw new AppError('VALIDATION_FAILED', `Retention can only be shortened: ${over.map((c) => `${c} ≤ ${platform[c]} days`).join(', ')}`, {
        details: { platform },
      });
    return o;
  };

  app.get(
    '/organizations/:orgId/retention',
    { schema: { tags: ['organizations'], params: IdParams('orgId'), response: { 200: Reply, ...errorResponses } } },
    async (req) => {
      await orgAccess(req, s, req.params.orgId, 'org:read');
      const org = await s.prisma.organization.findUniqueOrThrow({ where: { id: req.params.orgId }, select: { retentionDays: true } });
      const o = parseRetention(org.retentionDays);
      return { data: { platform, organization: o, effective: effectiveRetention(platform, o) } };
    },
  );

  app.put(
    '/organizations/:orgId/retention',
    {
      schema: {
        tags: ['organizations'],
        description: 'Replace the organization\'s retention overrides. Data older than the new retention is deleted within the hour.',
        params: IdParams('orgId'),
        body: Overrides,
        response: { 200: Reply, ...errorResponses },
      },
    },
    async (req) => {
      const orgId = req.params.orgId;
      await orgAccess(req, s, orgId, 'org:update');
      const next = check(parseRetention(req.body));
      const before = await s.prisma.organization.findUniqueOrThrow({ where: { id: orgId }, select: { retentionDays: true } });
      await s.prisma.organization.update({ where: { id: orgId }, data: { retentionDays: next } });
      await audit(s.prisma, req, {
        organizationId: orgId,
        action: 'organization.retention_updated',
        targetType: 'organization',
        targetId: orgId,
        metadata: { before: parseRetention(before.retentionDays), after: next },
      });
      return { data: { platform, organization: next, effective: effectiveRetention(platform, next) } };
    },
  );

  app.get(
    '/projects/:projectId/retention',
    { schema: { tags: ['projects'], params: IdParams('projectId'), response: { 200: Reply, ...errorResponses } } },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'project:read');
      const org = await s.prisma.organization.findUniqueOrThrow({ where: { id: project.organizationId }, select: { retentionDays: true } });
      const o = parseRetention(org.retentionDays);
      const p = parseRetention(project.retentionDays);
      return { data: { platform, organization: o, project: p, effective: effectiveRetention(platform, o, p) } };
    },
  );

  app.put(
    '/projects/:projectId/retention',
    {
      schema: {
        tags: ['projects'],
        description: 'Replace the project\'s retention overrides (they win over the organization\'s). Data older than the new retention is deleted within the hour.',
        params: IdParams('projectId'),
        body: Overrides,
        response: { 200: Reply, ...errorResponses },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'project:manage');
      const next = check(parseRetention(req.body));
      await s.prisma.project.update({ where: { id: project.id }, data: { retentionDays: next } });
      await audit(s.prisma, req, {
        organizationId: project.organizationId,
        action: 'project.retention_updated',
        targetType: 'project',
        targetId: project.id,
        metadata: { before: parseRetention(project.retentionDays), after: next },
      });
      const org = await s.prisma.organization.findUniqueOrThrow({ where: { id: project.organizationId }, select: { retentionDays: true } });
      const o = parseRetention(org.retentionDays);
      return { data: { platform, organization: o, project: next, effective: effectiveRetention(platform, o, next) } };
    },
  );
}
