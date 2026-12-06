import { Type } from '@fastify/type-provider-typebox';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError, slugify, sha256Hex } from '@moooni/shared';
import { limit } from '../services/rate-limits.ts';
import type { App, Services } from '../types.ts';
import { Me, errorResponses } from '../schemas.ts';
import { burnPasswordCheck, hashPassword, passwordProblem, verifyPassword } from '../services/passwords.ts';
import { SESSION_COOKIE, createSession } from '../services/sessions.ts';
import { createChallenge } from '../services/mfa.ts';
import { requireUser } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';

const Email = Type.String({ format: 'email', maxLength: 254 });
const Password = Type.String({ minLength: 1, maxLength: 256 });

export async function buildMe(s: Services, userId: string, csrfToken: string) {
  const user = await s.prisma.user.findUniqueOrThrow({ where: { id: userId } });
  const memberships = await s.prisma.membership.findMany({
    where: { userId },
    include: { organization: true },
  });
  const byOrg = new Map(memberships.map((m) => [m.organizationId, m]));
  const orgs = user.isSuperAdmin
    ? await s.prisma.organization.findMany({ orderBy: { name: 'asc' }, take: 500 })
    : memberships.map((m) => m.organization).sort((a, b) => a.name.localeCompare(b.name));
  return {
    user: { id: user.id, email: user.email, name: user.name, isSuperAdmin: user.isSuperAdmin, hasPassword: user.passwordHash !== null, mfaEnabled: user.totpEnabledAt !== null },
    csrfToken,
    organizations: orgs.map((o) => ({
      id: o.id,
      name: o.name,
      slug: o.slug,
      createdAt: o.createdAt.toISOString(),
      analyticsSessions: o.analyticsSessions,
      role: byOrg.get(o.id)?.role ?? 'ORGANIZATION_OWNER',
    })),
  };
}

export function setSessionCookie(s: Services, reply: FastifyReply, token: string, expiresAt: Date) {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: s.config.cookieSecure,
    expires: expiresAt,
  });
}

/** Creates the first super admin + organization. Safe against concurrent calls (advisory lock). */
export async function bootstrapFirstAdmin(
  s: Services,
  input: { name: string; email: string; password: string; organizationName: string },
): Promise<{ userId: string } | null> {
  const passwordHash = await hashPassword(input.password);
  return s.prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('moooni-bootstrap'))`;
    if ((await tx.user.count()) > 0) return null;
    const user = await tx.user.create({
      data: { email: input.email.toLowerCase(), name: input.name, passwordHash, isSuperAdmin: true },
    });
    const org = await tx.organization.create({
      data: { name: input.organizationName, slug: slugify(input.organizationName) },
    });
    await tx.membership.create({
      data: { organizationId: org.id, userId: user.id, role: 'ORGANIZATION_OWNER' },
    });
    return { userId: user.id };
  });
}

export async function authRoutes(app: App, s: Services): Promise<void> {
  // 10 attempts per 5 minutes per (address, e-mail) and 30 per 5 minutes per address (ADR 0040: shared across replicas).
  const loginPerAccount = limit(s.limiter, 'login-account', 2, 10);
  const loginPerAddress = limit(s.limiter, 'login-address', 6, 30);

  app.get(
    '/auth/setup-status',
    { config: { public: true }, schema: { tags: ['auth'], response: { 200: Type.Object({ needsSetup: Type.Boolean() }) } } },
    async () => ({ needsSetup: (await s.prisma.user.count()) === 0 }),
  );

  app.post(
    '/auth/setup',
    {
      config: { public: true },
      schema: {
        tags: ['auth'],
        description:
          'Create the first super administrator and organization. Only allowed while no users exist.',
        body: Type.Object({
          name: Type.String({ minLength: 1, maxLength: 100 }),
          email: Email,
          password: Password,
          organizationName: Type.String({ minLength: 1, maxLength: 100 }),
        }),
        response: { 200: Me, ...errorResponses, 409: errorResponses[400] },
      },
    },
    async (req, reply) => {
      const problem = passwordProblem(req.body.password);
      if (problem) throw new AppError('VALIDATION_FAILED', problem);
      const created = await bootstrapFirstAdmin(s, req.body);
      if (!created) throw new AppError('CONFLICT', 'Setup has already been completed');
      const session = await createSession(s.prisma, created.userId, s.config.sessionTtlHours, {
        ip: req.ip,
        userAgent: req.headers['user-agent'],
      });
      setSessionCookie(s, reply, session.token, session.expiresAt);
      return buildMe(s, created.userId, session.csrfToken);
    },
  );

  app.post(
    '/auth/login',
    {
      config: { public: true },
      schema: {
        tags: ['auth'],
        description: 'Password sign-in. With two-factor sign-in enabled the answer is `{ mfaRequired, mfaToken }`: send the token and a code to /auth/mfa/verify.',
        body: Type.Object({ email: Email, password: Password }),
        response: {
          200: Type.Union([Me, Type.Object({ mfaRequired: Type.Literal(true), mfaToken: Type.String() })]),
          ...errorResponses,
          429: errorResponses[400],
        },
      },
    },
    async (req: FastifyRequest<{ Body: { email: string; password: string } }>, reply) => {
      const email = req.body.email.toLowerCase();
      const wait = (await loginPerAccount(`${req.ip}:${email}`)) || (await loginPerAddress(req.ip));
      if (wait)
        throw new AppError('RATE_LIMITED', 'Too many login attempts, try again later', {
          retryAfterSec: wait,
        });
      const user = await s.prisma.user.findUnique({ where: { email } });
      if (!user) {
        await burnPasswordCheck(req.body.password);
        throw new AppError('UNAUTHENTICATED', 'Invalid email or password');
      }
      if (!user.passwordHash) {
        // SSO-only account: same answer and timing as a wrong password.
        await burnPasswordCheck(req.body.password);
        throw new AppError('UNAUTHENTICATED', 'Invalid email or password');
      }
      if (!(await verifyPassword(user.passwordHash, req.body.password)) || user.disabledAt)
        throw new AppError('UNAUTHENTICATED', 'Invalid email or password');
      // Only someone who knows the password learns that password sign-in is off for them.
      if (!s.config.auth.passwordLogin && !user.isSuperAdmin)
        throw new AppError('FORBIDDEN', 'Password sign-in is disabled; use single sign-on');
      // Second factor (ADR 0029): no session yet, only a short-lived challenge for /auth/mfa/verify.
      if (user.totpEnabledAt) return { mfaRequired: true as const, mfaToken: await createChallenge(s.prisma, user.id) };
      const session = await createSession(s.prisma, user.id, s.config.sessionTtlHours, {
        ip: req.ip,
        userAgent: req.headers['user-agent'],
      });
      await s.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
      setSessionCookie(s, reply, session.token, session.expiresAt);
      return buildMe(s, user.id, session.csrfToken);
    },
  );

  app.post(
    '/auth/logout',
    { config: { public: true }, schema: { tags: ['auth'], response: { 204: Type.Null() } } },
    async (req, reply) => {
      const token = req.cookies[SESSION_COOKIE];
      if (token) await s.prisma.session.deleteMany({ where: { id: sha256Hex(token) } });
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/auth/me',
    { schema: { tags: ['auth'], response: { 200: Me, ...errorResponses } } },
    async (req) => {
      const p = requireUser(req);
      return buildMe(s, p.userId, p.csrfToken);
    },
  );

  app.post(
    '/auth/change-password',
    {
      schema: {
        tags: ['auth'],
        description: 'Change own password. All other sessions are signed out.',
        body: Type.Object({ currentPassword: Password, newPassword: Password }),
        response: { 204: Type.Null(), ...errorResponses },
      },
    },
    async (req, reply) => {
      const p = requireUser(req);
      const problem = passwordProblem(req.body.newPassword);
      if (problem) throw new AppError('VALIDATION_FAILED', problem);
      const user = await s.prisma.user.findUniqueOrThrow({ where: { id: p.userId } });
      if (!user.passwordHash) throw new AppError('BAD_REQUEST', 'This account signs in with single sign-on and has no password');
      if (!(await verifyPassword(user.passwordHash, req.body.currentPassword)))
        throw new AppError('BAD_REQUEST', 'Current password is incorrect');
      await s.prisma.user.update({
        where: { id: p.userId },
        data: { passwordHash: await hashPassword(req.body.newPassword) },
      });
      await s.prisma.session.deleteMany({ where: { userId: p.userId, id: { not: p.sessionId } } });
      await s.prisma.passwordReset.deleteMany({ where: { userId: p.userId } }); // an unused reset link must not undo this
      await audit(s.prisma, req, {
        organizationId: null,
        action: 'user.password_changed',
        targetType: 'user',
        targetId: p.userId,
      });
      return reply.code(204).send(null);
    },
  );
}
