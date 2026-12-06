import { Type } from '@fastify/type-provider-typebox';
import { AppError, notFound } from '@moooni/shared';
import type { App, Services } from '../types.ts';
import { DateTime, IdParams, Nullable, Uuid, errorResponses } from '../schemas.ts';
import { requireSuperAdmin } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';

const AdminUser = Type.Object({
  id: Uuid,
  name: Type.String(),
  email: Type.String(),
  isSuperAdmin: Type.Boolean(),
  mfaEnabled: Type.Boolean(),
  sso: Type.Boolean({ description: 'Signs in with single sign-on' }),
  hasPassword: Type.Boolean(),
  disabled: Type.Boolean(),
  organizations: Type.Integer(),
  lastLoginAt: Nullable(DateTime),
  createdAt: DateTime,
});

/**
 * Accounts across the installation and who administers the platform (super administrators). There is always at
 * least one active super administrator: the last one cannot be removed.
 */
export async function adminUserRoutes(app: App, s: Services): Promise<void> {
  const present = (u: {
    id: string; name: string; email: string; isSuperAdmin: boolean; totpEnabledAt: Date | null; passwordHash: string | null; disabledAt: Date | null;
    lastLoginAt: Date | null; createdAt: Date; _count: { memberships: number; identities: number };
  }) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    isSuperAdmin: u.isSuperAdmin,
    mfaEnabled: u.totpEnabledAt !== null,
    sso: u._count.identities > 0,
    hasPassword: u.passwordHash !== null,
    disabled: u.disabledAt !== null,
    organizations: u._count.memberships,
    lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
    createdAt: u.createdAt.toISOString(),
  });
  const select = {
    id: true, name: true, email: true, isSuperAdmin: true, totpEnabledAt: true, passwordHash: true, disabledAt: true, lastLoginAt: true, createdAt: true,
    _count: { select: { memberships: true, identities: true } },
  } as const;

  app.get(
    '/admin/users',
    {
      schema: {
        tags: ['admin'],
        description: 'Accounts of the installation (super administrators only): super administrators first, then by name. `q` searches name and e-mail.',
        querystring: Type.Object({ q: Type.Optional(Type.String({ maxLength: 200 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })) }),
        response: { 200: Type.Object({ data: Type.Array(AdminUser), total: Type.Integer() }), ...errorResponses },
      },
    },
    async (req) => {
      requireSuperAdmin(req);
      const q = req.query.q?.trim();
      const where = q ? { OR: [{ name: { contains: q, mode: 'insensitive' as const } }, { email: { contains: q, mode: 'insensitive' as const } }] } : {};
      const [users, total] = await Promise.all([
        s.prisma.user.findMany({ where, select, orderBy: [{ isSuperAdmin: 'desc' }, { name: 'asc' }], take: req.query.limit ?? 50 }),
        s.prisma.user.count({ where }),
      ]);
      return { data: users.map(present), total };
    },
  );

  app.patch(
    '/admin/users/:userId',
    {
      schema: {
        tags: ['admin'],
        description:
          'Make an account a super administrator or remove the role (super administrators only). Takes effect on the next request of that account. The last active super administrator cannot be removed.',
        params: IdParams('userId'),
        body: Type.Object({ isSuperAdmin: Type.Boolean() }),
        response: { 200: Type.Object({ data: AdminUser }), ...errorResponses, 409: errorResponses[400] },
      },
    },
    async (req) => {
      requireSuperAdmin(req);
      const id = req.params.userId;
      const want = req.body.isSuperAdmin;
      const user = await s.prisma.$transaction(async (tx) => {
        // Serialize role changes so two administrators removing each other cannot leave none.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('moooni:super-admins'))`;
        const u = await tx.user.findUnique({ where: { id }, select });
        if (!u) throw notFound('User');
        if (u.isSuperAdmin === want) return u;
        if (want && u.disabledAt) throw new AppError('VALIDATION_FAILED', 'This account is disabled');
        if (!want) {
          const others = await tx.user.count({ where: { isSuperAdmin: true, disabledAt: null, id: { not: id } } });
          if (others === 0) throw new AppError('CONFLICT', 'There must be at least one super administrator: make someone else one first');
        }
        const updated = await tx.user.update({ where: { id }, data: { isSuperAdmin: want }, select });
        await audit(tx, req, {
          organizationId: null,
          action: want ? 'platform.super_admin_granted' : 'platform.super_admin_revoked',
          targetType: 'user',
          targetId: id,
          metadata: { email: u.email },
        });
        return updated;
      });
      return { data: present(user) };
    },
  );

  app.get(
    '/admin/audit-logs',
    {
      schema: {
        tags: ['admin'],
        description: 'Platform activity not tied to an organization (super administrators): branding, super administrators, organizations created or deleted, account security. Newest first.',
        querystring: Type.Object({ before: Type.Optional(Type.String({ pattern: '^[0-9]{1,19}$', description: 'id of the last entry of the previous page' })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })) }),
        response: {
          200: Type.Object({
            data: Type.Array(
              Type.Object({
                id: Type.String(),
                ts: DateTime,
                action: Type.String(),
                targetType: Type.String(),
                targetId: Nullable(Type.String()),
                actor: Nullable(Type.Object({ id: Uuid, name: Type.String(), email: Type.String() })),
                ip: Nullable(Type.String()),
                metadata: Type.Unknown(),
              }),
            ),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      requireSuperAdmin(req);
      const rows = await s.prisma.auditLog.findMany({
        where: { organizationId: null, ...(req.query.before ? { id: { lt: BigInt(req.query.before) } } : {}) },
        orderBy: { id: 'desc' },
        take: req.query.limit ?? 50,
      });
      const ids = [...new Set(rows.map((r) => r.actorUserId).filter((x): x is string => !!x))];
      const people = new Map((await s.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } })).map((u) => [u.id, u]));
      return {
        data: rows.map((r) => ({
          id: String(r.id),
          ts: r.createdAt.toISOString(),
          action: r.action,
          targetType: r.targetType,
          targetId: r.targetId,
          actor: r.actorUserId ? (people.get(r.actorUserId) ?? null) : null,
          ip: r.ip,
          metadata: r.metadata ?? null,
        })),
      };
    },
  );
}
