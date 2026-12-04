import { Type } from '@fastify/type-provider-typebox';
import { AppError, notFound, slugify } from '@moooni/shared';
import { ChTelemetryPurge, PgTelemetryPurge } from '@moooni/telemetry-storage';
import type { App, Services } from '../types.ts';
import {
  Application,
  ApplicationTypeSchema,
  DataOf,
  IpRule,
  IdParams,
  ListOf,
  Nullable,
  Project,
  errorResponses,
  iso,
} from '../schemas.ts';
import { orgAccess, orgScope, projectAccess } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';

const Slug = Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,47}$' });
const isUniqueViolation = (err: unknown) => (err as { code?: string }).code === 'P2002';

export async function projectRoutes(app: App, s: Services): Promise<void> {
  app.get(
    '/organizations/:orgId/projects',
    {
      schema: {
        tags: ['projects'],
        params: IdParams('orgId'),
        response: { 200: ListOf(Project), ...errorResponses },
      },
    },
    async (req) => {
      const scope = await orgScope(req, s, req.params.orgId, 'project:read');
      const rows = await s.prisma.project.findMany({
        where: { organizationId: req.params.orgId, ...(scope.projects ? { id: { in: [...scope.projects] } } : {}) },
        orderBy: { name: 'asc' },
        take: 1000,
      });
      return { data: rows.map(iso), nextCursor: null };
    },
  );

  app.post(
    '/organizations/:orgId/projects',
    {
      schema: {
        tags: ['projects'],
        params: IdParams('orgId'),
        body: Type.Object({
          name: Type.String({ minLength: 1, maxLength: 100 }),
          slug: Type.Optional(Slug),
          description: Type.Optional(Type.String({ maxLength: 1000 })),
        }),
        response: { 201: DataOf(Project), ...errorResponses, 409: errorResponses[400] },
      },
    },
    async (req, reply) => {
      await orgAccess(req, s, req.params.orgId, 'project:manage');
      try {
        const p = await s.prisma.project.create({
          data: {
            organizationId: req.params.orgId,
            name: req.body.name,
            slug: req.body.slug ?? slugify(req.body.name),
            description: req.body.description ?? null,
          },
        });
        await audit(s.prisma, req, {
          organizationId: p.organizationId,
          action: 'project.created',
          targetType: 'project',
          targetId: p.id,
          metadata: { name: p.name },
        });
        return reply.code(201).send({ data: iso(p) });
      } catch (err) {
        if (isUniqueViolation(err)) throw new AppError('CONFLICT', 'A project with this slug already exists');
        throw err;
      }
    },
  );

  app.get(
    '/projects/:projectId',
    {
      schema: {
        tags: ['projects'],
        params: IdParams('projectId'),
        response: { 200: DataOf(Project), ...errorResponses },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'project:read');
      return { data: iso(project) };
    },
  );

  app.patch(
    '/projects/:projectId',
    {
      schema: {
        tags: ['projects'],
        params: IdParams('projectId'),
        body: Type.Object({
          name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
          description: Type.Optional(Nullable(Type.String({ maxLength: 1000 }))),
        }),
        response: { 200: DataOf(Project), ...errorResponses },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'project:manage');
      const p = await s.prisma.project.update({ where: { id: project.id }, data: req.body });
      await audit(s.prisma, req, {
        organizationId: p.organizationId,
        action: 'project.updated',
        targetType: 'project',
        targetId: p.id,
        metadata: req.body,
      });
      return { data: iso(p) };
    },
  );

  app.delete(
    '/projects/:projectId',
    {
      schema: {
        tags: ['projects'],
        params: IdParams('projectId'),
        response: { 204: Type.Null(), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'project:manage');
      await s.prisma.project.delete({ where: { id: project.id } });
      await new PgTelemetryPurge(s.pool).project(project.organizationId, project.id);
      if (s.clickhouse) await new ChTelemetryPurge(s.clickhouse).project(project.organizationId, project.id);
      await s.artifacts.deletePrefix(`${project.organizationId}/${project.id}`);
      await audit(s.prisma, req, {
        organizationId: project.organizationId,
        action: 'project.deleted',
        targetType: 'project',
        targetId: project.id,
        metadata: { name: project.name },
      });
      return reply.code(204).send(null);
    },
  );

  // ---- applications ----
  app.get(
    '/projects/:projectId/applications',
    {
      schema: {
        tags: ['applications'],
        params: IdParams('projectId'),
        response: { 200: ListOf(Application), ...errorResponses },
      },
    },
    async (req) => {
      await projectAccess(req, s, req.params.projectId, 'project:read');
      const rows = await s.prisma.application.findMany({
        where: { projectId: req.params.projectId },
        orderBy: { name: 'asc' },
        take: 1000,
      });
      return { data: rows.map(iso), nextCursor: null };
    },
  );

  app.post(
    '/projects/:projectId/applications',
    {
      schema: {
        tags: ['applications'],
        params: IdParams('projectId'),
        body: Type.Object({
          name: Type.String({ minLength: 1, maxLength: 100 }),
          slug: Type.Optional(Slug),
          type: ApplicationTypeSchema,
          url: Type.Optional(Type.String({ format: 'uri', maxLength: 2048 })),
          excludedIps: Type.Optional(Type.Array(IpRule, { maxItems: 100 })),
        }),
        response: { 201: DataOf(Application), ...errorResponses, 409: errorResponses[400] },
      },
    },
    async (req, reply) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'project:manage');
      try {
        const a = await s.prisma.application.create({
          data: {
            organizationId: project.organizationId,
            projectId: project.id,
            name: req.body.name,
            slug: req.body.slug ?? slugify(req.body.name),
            type: req.body.type,
            url: req.body.url ?? null,
            excludedIps: req.body.excludedIps ?? [],
          },
        });
        await audit(s.prisma, req, {
          organizationId: a.organizationId,
          action: 'application.created',
          targetType: 'application',
          targetId: a.id,
          metadata: { name: a.name },
        });
        return reply.code(201).send({ data: iso(a) });
      } catch (err) {
        if (isUniqueViolation(err))
          throw new AppError('CONFLICT', 'An application with this slug already exists in the project');
        throw err;
      }
    },
  );

  const loadApp = async (
    req: Parameters<typeof projectAccess>[0],
    id: string,
    perm: 'project:read' | 'project:manage',
  ) => {
    const a = await s.prisma.application.findUnique({ where: { id } });
    if (!a) throw notFound('Application');
    await projectAccess(req, s, a.projectId, perm).catch((err) => {
      throw err instanceof AppError && err.code === 'NOT_FOUND' ? notFound('Application') : err;
    });
    return a;
  };

  app.get(
    '/applications/:applicationId',
    {
      schema: {
        tags: ['applications'],
        params: IdParams('applicationId'),
        response: { 200: DataOf(Application), ...errorResponses },
      },
    },
    async (req) => ({
      data: iso(await loadApp(req, req.params.applicationId, 'project:read')),
    }),
  );

  app.patch(
    '/applications/:applicationId',
    {
      schema: {
        tags: ['applications'],
        params: IdParams('applicationId'),
        body: Type.Object({
          name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
          type: Type.Optional(ApplicationTypeSchema),
          url: Type.Optional(Nullable(Type.String({ format: 'uri', maxLength: 2048 }))),
          excludedIps: Type.Optional(Type.Array(IpRule, { maxItems: 100 })),
        }),
        response: { 200: DataOf(Application), ...errorResponses },
      },
    },
    async (req) => {
      const a = await loadApp(req, req.params.applicationId, 'project:manage');
      const u = await s.prisma.application.update({ where: { id: a.id }, data: req.body });
      await audit(s.prisma, req, {
        organizationId: a.organizationId,
        action: 'application.updated',
        targetType: 'application',
        targetId: a.id,
        metadata: req.body,
      });
      return { data: iso(u) };
    },
  );

  app.delete(
    '/applications/:applicationId',
    {
      schema: {
        tags: ['applications'],
        params: IdParams('applicationId'),
        response: { 204: Type.Null(), ...errorResponses },
      },
    },
    async (req, reply) => {
      const a = await loadApp(req, req.params.applicationId, 'project:manage');
      await s.prisma.application.delete({ where: { id: a.id } });
      await audit(s.prisma, req, {
        organizationId: a.organizationId,
        action: 'application.deleted',
        targetType: 'application',
        targetId: a.id,
        metadata: { name: a.name },
      });
      return reply.code(204).send(null);
    },
  );
}
