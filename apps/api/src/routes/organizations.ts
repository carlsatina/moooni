import { Type } from '@fastify/type-provider-typebox';
import { AppError, ROLE_RANK, forbidden, hashLike, notFound, slugify } from '../util.ts';
import { ChTelemetryPurge, PgTelemetryPurge } from '@moooni/telemetry-storage';
import type { App, Services } from '../types.ts';
import {
  DataOf,
  IdParams,
  ListOf,
  Member,
  Organization,
  OrgRoleSchema,
  Nullable,
  Uuid,
  errorResponses,
  iso,
} from '../schemas.ts';
import { orgAccess, requirePrincipal, requireSuperAdmin } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';
import { hashPassword, passwordProblem } from '../services/passwords.ts';
import type { OrgRole } from '@moooni/database';

const OrgParams = IdParams('orgId');
/** Member as the API shows it; `projectIds` null = every project (ADR 0030). */
function presentMember(m: {
  userId: string;
  role: OrgRole;
  allProjects: boolean;
  createdAt: Date;
  user: { email: string; name: string };
  projects: { projectId: string }[];
}) {
  const unrestricted = m.allProjects || m.role === 'ORGANIZATION_OWNER' || m.role === 'ADMIN';
  return {
    userId: m.userId,
    email: m.user.email,
    name: m.user.name,
    role: m.role,
    projectIds: unrestricted ? null : m.projects.map((p) => p.projectId).sort(),
    createdAt: m.createdAt.toISOString(),
  };
}

const MemberParams = Type.Object({
  orgId: Type.String({ format: 'uuid' }),
  userId: Type.String({ format: 'uuid' }),
});

async function uniqueOrgSlug(s: Services, base: string): Promise<string> {
  const root = slugify(base);
  for (let i = 0; i < 50; i++) {
    const slug = i === 0 ? root : `${root}-${i + 1}`;
    if (!(await s.prisma.organization.findUnique({ where: { slug } }))) return slug;
  }
  return `${root}-${hashLike()}`;
}

export async function organizationRoutes(app: App, s: Services): Promise<void> {
  app.get(
    '/organizations',
    { schema: { tags: ['organizations'], response: { 200: ListOf(Organization), ...errorResponses } } },
    async (req) => {
      const p = requirePrincipal(req);
      if (p.kind === 'apiKey') {
        const o = await s.prisma.organization.findUniqueOrThrow({ where: { id: p.organizationId } });
        return { data: [{ ...iso(o), role: p.role }], nextCursor: null };
      }
      if (p.isSuperAdmin) {
        const orgs = await s.prisma.organization.findMany({ orderBy: { name: 'asc' }, take: 500 });
        return {
          data: orgs.map((o) => ({ ...iso(o), role: 'ORGANIZATION_OWNER' as const })),
          nextCursor: null,
        };
      }
      const ms = await s.prisma.membership.findMany({
        where: { userId: p.userId },
        include: { organization: true },
      });
      return { data: ms.map((m) => ({ ...iso(m.organization), role: m.role })), nextCursor: null };
    },
  );

  app.post(
    '/organizations',
    {
      schema: {
        tags: ['organizations'],
        description: 'Create an organization (super administrators only). The creator becomes its owner.',
        body: Type.Object({ name: Type.String({ minLength: 1, maxLength: 100 }) }),
        response: { 201: DataOf(Organization), ...errorResponses },
      },
    },
    async (req, reply) => {
      const p = requireSuperAdmin(req);
      const org = await s.prisma.organization.create({
        data: {
          name: req.body.name,
          slug: await uniqueOrgSlug(s, req.body.name),
          memberships: { create: { userId: p.userId, role: 'ORGANIZATION_OWNER' } },
        },
      });
      await audit(s.prisma, req, {
        organizationId: org.id,
        action: 'organization.created',
        targetType: 'organization',
        targetId: org.id,
      });
      return reply.code(201).send({ data: { ...iso(org), role: 'ORGANIZATION_OWNER' as const } });
    },
  );

  app.get(
    '/organizations/:orgId',
    {
      schema: {
        tags: ['organizations'],
        params: OrgParams,
        response: { 200: DataOf(Organization), ...errorResponses },
      },
    },
    async (req) => {
      const role = await orgAccess(req, s, req.params.orgId, 'org:read');
      const org = await s.prisma.organization.findUniqueOrThrow({ where: { id: req.params.orgId } });
      return { data: { ...iso(org), role } };
    },
  );

  app.patch(
    '/organizations/:orgId',
    {
      schema: {
        tags: ['organizations'],
        params: OrgParams,
        body: Type.Object(
          {
            name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
            analyticsSessions: Type.Optional(Type.Boolean({ description: 'Analytics → Sessions may list individual visits (ADR 0042)' })),
          },
          { minProperties: 1 },
        ),
        response: { 200: DataOf(Organization), ...errorResponses },
      },
    },
    async (req) => {
      const role = await orgAccess(req, s, req.params.orgId, 'org:update');
      const org = await s.prisma.organization.update({
        where: { id: req.params.orgId },
        data: { name: req.body.name, analyticsSessions: req.body.analyticsSessions },
      });
      await audit(s.prisma, req, {
        organizationId: org.id,
        action: 'organization.updated',
        targetType: 'organization',
        targetId: org.id,
        metadata: { ...(req.body.name !== undefined ? { name: org.name } : {}), ...(req.body.analyticsSessions !== undefined ? { analyticsSessions: org.analyticsSessions } : {}) },
      });
      return { data: { ...iso(org), role } };
    },
  );

  app.delete(
    '/organizations/:orgId',
    {
      schema: {
        tags: ['organizations'],
        params: OrgParams,
        response: { 204: Type.Null(), ...errorResponses },
      },
    },
    async (req, reply) => {
      await orgAccess(req, s, req.params.orgId, 'org:delete');
      await s.prisma.organization.delete({ where: { id: req.params.orgId } });
      await new PgTelemetryPurge(s.pool).organization(req.params.orgId);
      if (s.clickhouse) await new ChTelemetryPurge(s.clickhouse).organization(req.params.orgId);
      await s.artifacts.deletePrefix(req.params.orgId);
      await audit(s.prisma, req, {
        organizationId: null,
        action: 'organization.deleted',
        targetType: 'organization',
        targetId: req.params.orgId,
      });
      return reply.code(204).send(null);
    },
  );

  // ---- members ----
  app.get(
    '/organizations/:orgId/members',
    {
      schema: { tags: ['members'], params: OrgParams, response: { 200: ListOf(Member), ...errorResponses } },
    },
    async (req) => {
      await orgAccess(req, s, req.params.orgId, 'member:read');
      const ms = await s.prisma.membership.findMany({
        where: { organizationId: req.params.orgId },
        include: { user: true, projects: { select: { projectId: true } } },
        orderBy: { createdAt: 'asc' },
      });
      return { data: ms.map(presentMember), nextCursor: null };
    },
  );

  const assertCanGrant = (actor: OrgRole, target: OrgRole) => {
    if (ROLE_RANK[target] > ROLE_RANK[actor]) throw forbidden('You cannot grant a role higher than your own');
  };
  const assertNotLastOwner = async (orgId: string, userId: string) => {
    const owners = await s.prisma.membership.findMany({
      where: { organizationId: orgId, role: 'ORGANIZATION_OWNER' },
      select: { userId: true },
    });
    if (owners.length === 1 && owners[0]!.userId === userId)
      throw new AppError('CONFLICT', 'An organization must keep at least one owner');
  };

  app.post(
    '/organizations/:orgId/members',
    {
      schema: {
        tags: ['members'],
        description:
          'Add an existing user by email, or create a new user (name + initial password required; with single sign-on configured the password may be left out).',
        params: OrgParams,
        body: Type.Object({
          email: Type.String({ format: 'email', maxLength: 254 }),
          role: OrgRoleSchema,
          name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
          password: Type.Optional(Type.String({ maxLength: 256 })),
        }),
        response: { 201: DataOf(Member), ...errorResponses, 409: errorResponses[400] },
      },
    },
    async (req, reply) => {
      const actorRole = await orgAccess(req, s, req.params.orgId, 'member:manage');
      assertCanGrant(actorRole, req.body.role);
      const email = req.body.email.toLowerCase();
      let user = await s.prisma.user.findUnique({ where: { email } });
      if (!user) {
        // With single sign-on, new users may be created without a password: they sign in through the provider,
        // matched by their verified e-mail address (ADR 0028).
        const ssoOnly = !req.body.password && s.config.auth.oidc !== null;
        if (!req.body.name || (!req.body.password && !ssoOnly))
          throw new AppError(
            'VALIDATION_FAILED',
            'User does not exist: name and password are required to create it',
          );
        if (req.body.password) {
          const problem = passwordProblem(req.body.password);
          if (problem) throw new AppError('VALIDATION_FAILED', problem);
        }
        user = await s.prisma.user.create({
          data: { email, name: req.body.name, passwordHash: req.body.password ? await hashPassword(req.body.password) : null },
        });
      }
      const existing = await s.prisma.membership.findUnique({
        where: { organizationId_userId: { organizationId: req.params.orgId, userId: user.id } },
      });
      if (existing) throw new AppError('CONFLICT', 'User is already a member');
      const m = await s.prisma.membership.create({
        data: { organizationId: req.params.orgId, userId: user.id, role: req.body.role },
      });
      await audit(s.prisma, req, {
        organizationId: req.params.orgId,
        action: 'member.added',
        targetType: 'user',
        targetId: user.id,
        metadata: { role: m.role },
      });
      return reply
        .code(201)
        .send({
          data: {
            userId: user.id,
            email: user.email,
            name: user.name,
            role: m.role,
            projectIds: null,
            createdAt: m.createdAt.toISOString(),
          },
        });
    },
  );

  app.patch(
    '/organizations/:orgId/members/:userId',
    {
      schema: {
        tags: ['members'],
        description: 'Change the role, or limit the member to some projects (`projectIds`; null = every project). Owners and admins always see every project.',
        params: MemberParams,
        body: Type.Object(
          { role: Type.Optional(OrgRoleSchema), projectIds: Type.Optional(Nullable(Type.Array(Uuid, { maxItems: 1000, uniqueItems: true }))) },
          { minProperties: 1 },
        ),
        response: { 200: DataOf(Member), ...errorResponses, 409: errorResponses[400] },
      },
    },
    async (req) => {
      const orgId = req.params.orgId;
      const actorRole = await orgAccess(req, s, orgId, 'member:manage');
      const key = { organizationId_userId: { organizationId: orgId, userId: req.params.userId } };
      const m = await s.prisma.membership.findUnique({ where: key, include: { user: true, projects: { select: { projectId: true } } } });
      if (!m) throw notFound('Member');
      const role = req.body.role ?? m.role;
      assertCanGrant(actorRole, role);
      assertCanGrant(actorRole, m.role);
      if (m.role === 'ORGANIZATION_OWNER' && role !== 'ORGANIZATION_OWNER') await assertNotLastOwner(orgId, req.params.userId);
      const unrestricted = role === 'ORGANIZATION_OWNER' || role === 'ADMIN';
      const ids = req.body.projectIds;
      if (ids && unrestricted) throw new AppError('VALIDATION_FAILED', 'Owners and admins always see every project');
      if (ids?.length && (await s.prisma.project.count({ where: { id: { in: ids }, organizationId: orgId } })) !== ids.length)
        throw new AppError('VALIDATION_FAILED', 'Unknown project');
      // Promotion to owner/admin lifts any project limit.
      const allProjects = unrestricted ? true : ids === undefined ? m.allProjects : ids === null;
      await s.prisma.$transaction([
        s.prisma.membership.update({ where: key, data: { role, allProjects } }),
        ...(ids !== undefined || allProjects
          ? [
              s.prisma.projectMember.deleteMany({ where: { organizationId: orgId, userId: m.userId } }),
              ...(ids ? [s.prisma.projectMember.createMany({ data: ids.map((projectId) => ({ organizationId: orgId, userId: m.userId, projectId })) })] : []),
            ]
          : []),
      ]);
      const after = await s.prisma.membership.findUniqueOrThrow({ where: key, include: { user: true, projects: { select: { projectId: true } } } });
      if (role !== m.role)
        await audit(s.prisma, req, { organizationId: orgId, action: 'member.role_changed', targetType: 'user', targetId: m.userId, metadata: { from: m.role, to: role } });
      const before = presentMember(m).projectIds;
      const now = presentMember(after).projectIds;
      if (JSON.stringify(before) !== JSON.stringify(now))
        await audit(s.prisma, req, { organizationId: orgId, action: 'member.projects_changed', targetType: 'user', targetId: m.userId, metadata: { from: before, to: now } });
      return { data: presentMember(after) };
    },
  );

  app.delete(
    '/organizations/:orgId/members/:userId',
    {
      schema: {
        tags: ['members'],
        params: MemberParams,
        response: { 204: Type.Null(), ...errorResponses, 409: errorResponses[400] },
      },
    },
    async (req, reply) => {
      const actorRole = await orgAccess(req, s, req.params.orgId, 'member:manage');
      const m = await s.prisma.membership.findUnique({
        where: { organizationId_userId: { organizationId: req.params.orgId, userId: req.params.userId } },
      });
      if (!m) throw notFound('Member');
      assertCanGrant(actorRole, m.role);
      if (m.role === 'ORGANIZATION_OWNER') await assertNotLastOwner(req.params.orgId, req.params.userId);
      await s.prisma.membership.delete({
        where: { organizationId_userId: { organizationId: req.params.orgId, userId: req.params.userId } },
      });
      await audit(s.prisma, req, {
        organizationId: req.params.orgId,
        action: 'member.removed',
        targetType: 'user',
        targetId: m.userId,
      });
      return reply.code(204).send(null);
    },
  );
}
