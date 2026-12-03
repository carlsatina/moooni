import { Type } from '@fastify/type-provider-typebox';
import { AppError, notFound, roleHas } from '@moooni/shared';
import type { App, Services } from '../types.ts';
import { DateTime, IdParams, Uuid, errorResponses } from '../schemas.ts';
import { projectAccess } from '../plugins/auth.ts';

const QueryValue = Type.Union([Type.String({ maxLength: 2048 }), Type.Array(Type.String({ maxLength: 2048 }), { maxItems: 20 })]);
const SavedQuery = Type.Object({
  id: Uuid,
  projectId: Uuid,
  name: Type.String(),
  kind: Type.String(),
  query: Type.Record(Type.String(), QueryValue),
  shared: Type.Boolean(),
  mine: Type.Boolean(),
  owner: Type.String(),
  createdAt: DateTime,
});

/** Saved log searches: private to their author unless shared with everyone who can read the project. */
export async function savedQueryRoutes(app: App, s: Services): Promise<void> {
  const userId = (req: { principal: unknown }) => {
    const p = req.principal as { kind: string; userId?: string } | null;
    if (p?.kind !== 'user' || !p.userId) throw new AppError('FORBIDDEN', 'Saved queries belong to users');
    return p.userId;
  };

  app.get(
    '/projects/:projectId/saved-queries',
    {
      schema: {
        tags: ['logs'],
        params: IdParams('projectId'),
        querystring: Type.Object({ kind: Type.Optional(Type.String({ maxLength: 32 })) }),
        response: { 200: Type.Object({ data: Type.Array(SavedQuery) }), ...errorResponses },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'telemetry:read');
      const me = userId(req);
      const rows = await s.prisma.savedQuery.findMany({
        where: { projectId: project.id, kind: req.query.kind ?? 'logs', OR: [{ userId: me }, { shared: true }] },
        include: { user: { select: { name: true } } },
        orderBy: { name: 'asc' },
      });
      return {
        data: rows.map((r) => ({
          id: r.id,
          projectId: r.projectId,
          name: r.name,
          kind: r.kind,
          query: r.query as Record<string, string | string[]>,
          shared: r.shared,
          mine: r.userId === me,
          owner: r.user.name,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    },
  );

  app.post(
    '/projects/:projectId/saved-queries',
    {
      schema: {
        tags: ['logs'],
        params: IdParams('projectId'),
        body: Type.Object({
          name: Type.String({ minLength: 1, maxLength: 100 }),
          kind: Type.Optional(Type.String({ maxLength: 32 })),
          query: Type.Record(Type.String({ maxLength: 64 }), QueryValue, { maxProperties: 30 }),
          shared: Type.Optional(Type.Boolean()),
        }),
        response: { 201: Type.Object({ data: SavedQuery }), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'telemetry:read');
      const me = userId(req);
      const r = await s.prisma.savedQuery.create({
        data: {
          organizationId: project.organizationId,
          projectId: project.id,
          userId: me,
          name: req.body.name,
          kind: req.body.kind ?? 'logs',
          query: req.body.query,
          shared: req.body.shared ?? false,
        },
        include: { user: { select: { name: true } } },
      });
      return reply.code(201).send({
        data: { id: r.id, projectId: r.projectId, name: r.name, kind: r.kind, query: req.body.query, shared: r.shared, mine: true, owner: r.user.name, createdAt: r.createdAt.toISOString() },
      });
    },
  );

  app.delete(
    '/saved-queries/:savedQueryId',
    { schema: { tags: ['logs'], params: IdParams('savedQueryId'), response: { 204: Type.Null(), ...errorResponses } } },
    async (req, reply) => {
      const me = userId(req);
      const r = await s.prisma.savedQuery.findUnique({ where: { id: req.params.savedQueryId } });
      if (!r) throw notFound('Saved query');
      const { role } = await projectAccess(req, s, r.projectId, 'telemetry:read').catch((err) => {
        throw err instanceof AppError && err.code === 'NOT_FOUND' ? notFound('Saved query') : err;
      });
      // Your own, or (for shared ones) anyone allowed to manage the project.
      const canManage = roleHas(role, 'project:manage');
      if (r.userId !== me && !(r.shared && canManage)) {
        if (!r.shared) throw notFound('Saved query');
        throw new AppError('FORBIDDEN', 'Only the author or a project manager can delete this saved query');
      }
      await s.prisma.savedQuery.delete({ where: { id: r.id } });
      return reply.code(204).send(null);
    },
  );
}
