import { Type } from '@fastify/type-provider-typebox';
import { decodeCursor, encodeCursor } from '@moooni/shared';
import type { App, Services } from '../types.ts';
import { DateTime, IdParams, Nullable, errorResponses } from '../schemas.ts';
import { orgAccess } from '../plugins/auth.ts';

const AuditItem = Type.Object({
  id: Type.String(),
  action: Type.String(),
  targetType: Type.String(),
  targetId: Nullable(Type.String()),
  actor: Nullable(
    Type.Object({ kind: Type.Enum(['user', 'apiKey']), id: Type.String(), label: Type.String() }),
  ),
  metadata: Type.Unknown(),
  ip: Nullable(Type.String()),
  createdAt: DateTime,
});

export async function auditRoutes(app: App, s: Services): Promise<void> {
  app.get(
    '/organizations/:orgId/audit-logs',
    {
      schema: {
        tags: ['audit'],
        params: IdParams('orgId'),
        querystring: Type.Object({
          cursor: Type.Optional(Type.String({ maxLength: 200 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
        }),
        response: {
          200: Type.Object({ data: Type.Array(AuditItem), nextCursor: Nullable(Type.String()) }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      await orgAccess(req, s, req.params.orgId, 'audit:read');
      const limit = req.query.limit ?? 50;
      const before = req.query.cursor ? BigInt(String(decodeCursor(req.query.cursor, 1)[0])) : undefined;
      const rows = await s.prisma.auditLog.findMany({
        where: { organizationId: req.params.orgId, ...(before !== undefined ? { id: { lt: before } } : {}) },
        orderBy: { id: 'desc' },
        take: limit + 1,
      });
      const page = rows.slice(0, limit);
      const userIds = [...new Set(page.map((r) => r.actorUserId).filter((x): x is string => !!x))];
      const keyIds = [...new Set(page.map((r) => r.actorApiKeyId).filter((x): x is string => !!x))];
      const [users, keys] = await Promise.all([
        s.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, email: true } }),
        s.prisma.apiKey.findMany({
          where: { id: { in: keyIds } },
          select: { id: true, name: true, prefix: true },
        }),
      ]);
      const u = new Map(users.map((x) => [x.id, x.email]));
      const k = new Map(keys.map((x) => [x.id, `${x.name} (${x.prefix}…)`]));
      return {
        data: page.map((r) => ({
          id: r.id.toString(),
          action: r.action,
          targetType: r.targetType,
          targetId: r.targetId,
          actor: r.actorUserId
            ? { kind: 'user' as const, id: r.actorUserId, label: u.get(r.actorUserId) ?? 'deleted user' }
            : r.actorApiKeyId
              ? {
                  kind: 'apiKey' as const,
                  id: r.actorApiKeyId,
                  label: k.get(r.actorApiKeyId) ?? 'deleted key',
                }
              : null,
          metadata: r.metadata,
          ip: r.ip,
          createdAt: r.createdAt.toISOString(),
        })),
        nextCursor:
          rows.length > limit && page.length ? encodeCursor([page[page.length - 1]!.id.toString()]) : null,
      };
    },
  );
}
