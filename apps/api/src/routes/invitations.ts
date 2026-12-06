import { Type } from '@fastify/type-provider-typebox';
import type { Mailer } from '@moooni/notifications';
import type { OrgRole } from '@moooni/database';
import { sha256Hex } from '@moooni/shared';
import { AppError, ROLE_RANK, forbidden, notFound } from '../util.ts';
import type { App, Services } from '../types.ts';
import { ListOf, Me, Nullable, OrgRoleSchema, Uuid, errorResponses } from '../schemas.ts';
import { orgAccess } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';
import { hashPassword, passwordProblem } from '../services/passwords.ts';
import { createSession } from '../services/sessions.ts';
import { perAddressLimit } from '../services/rate-limits.ts';
import { INVITE_TTL_MS, TOKEN_RE, invitationMail, linkToken } from '../services/account-mail.ts';
import type { BrandingService } from '../services/branding.ts';
import { buildMe, setSessionCookie } from './auth.ts';

/**
 * Invitations (ADR 0037): an administrator invites an e-mail address with a role (and, below admin, optionally a
 * set of projects); the invitee accepts through a one-time link, creating an account or joining with an existing one.
 */
const Invitation = Type.Object({
  id: Uuid,
  email: Type.String(),
  role: OrgRoleSchema,
  /** null = every project. */
  projectIds: Nullable(Type.Array(Uuid)),
  invitedBy: Nullable(Type.String()),
  expiresAt: Type.String({ format: 'date-time' }),
  expired: Type.Boolean(),
  createdAt: Type.String({ format: 'date-time' }),
});
const Sent = Type.Object({
  data: Invitation,
  /** false: SMTP is not configured or the mail server refused; share `inviteUrl` yourself. */
  emailSent: Type.Boolean(),
  emailError: Type.Optional(Type.String()),
  /** Only when the e-mail was not sent: the link to pass on. */
  inviteUrl: Type.Optional(Type.String()),
});
const OrgParams = Type.Object({ orgId: Uuid });
const InvParams = Type.Object({ orgId: Uuid, invitationId: Uuid });
const TokenParams = Type.Object({ token: Type.String({ maxLength: 64 }) });

type Row = {
  id: string;
  email: string;
  role: OrgRole;
  allProjects: boolean;
  projectIds: string[];
  expiresAt: Date;
  createdAt: Date;
  invitedBy: { name: string } | null;
};
const unrestricted = (role: OrgRole) => role === 'ORGANIZATION_OWNER' || role === 'ADMIN';
function present(r: Row) {
  return {
    id: r.id,
    email: r.email,
    role: r.role,
    projectIds: r.allProjects || unrestricted(r.role) ? null : [...r.projectIds].sort(),
    invitedBy: r.invitedBy?.name ?? null,
    expiresAt: r.expiresAt.toISOString(),
    expired: r.expiresAt <= new Date(),
    createdAt: r.createdAt.toISOString(),
  };
}

export async function invitationRoutes(app: App, s: Services, brand: BrandingService, mailer: Mailer | null): Promise<void> {
  const publicLimit = perAddressLimit(s.limiter, 'invitation', 30);
  const inviteUrl = (token: string) => `${s.config.publicUrl.replace(/\/$/, '')}/invite/${token}`;

  /** Issues a new link (replacing any earlier one) and e-mails it. */
  async function issue(orgId: string, invitationId: string) {
    const { token, hash } = linkToken();
    const inv = await s.prisma.invitation.update({
      where: { id: invitationId },
      data: { tokenHash: hash, expiresAt: new Date(Date.now() + INVITE_TTL_MS) },
      include: { invitedBy: { select: { name: true } }, organization: { select: { name: true } } },
    });
    const url = inviteUrl(token);
    let emailError: string | undefined;
    if (mailer) {
      try {
        const b = (await brand.get()).branding.productName;
        await mailer.send({ to: inv.email, brand: b, ...invitationMail({ brand: b, organization: inv.organization.name, inviter: inv.invitedBy?.name ?? null, url }) });
        return { data: present(inv), emailSent: true };
      } catch (err) {
        s.logger.warn({ err, organizationId: orgId }, 'invitation e-mail failed');
        emailError = `The mail server refused the message: ${(err as Error).message.slice(0, 200)}`;
      }
    }
    return { data: present(inv), emailSent: false, ...(emailError ? { emailError } : {}), inviteUrl: url };
  }

  app.get(
    '/organizations/:orgId/invitations',
    { schema: { tags: ['members'], description: 'Pending invitations (expired ones included until revoked or resent).', params: OrgParams, response: { 200: ListOf(Invitation), ...errorResponses } } },
    async (req) => {
      await orgAccess(req, s, req.params.orgId, 'member:manage');
      const rows = await s.prisma.invitation.findMany({
        where: { organizationId: req.params.orgId },
        include: { invitedBy: { select: { name: true } } },
        orderBy: { createdAt: 'desc' },
      });
      return { data: rows.map(present), nextCursor: null };
    },
  );

  app.post(
    '/organizations/:orgId/invitations',
    {
      schema: {
        tags: ['members'],
        description:
          'Invite someone by e-mail. The link (valid 7 days) is e-mailed when SMTP is configured; otherwise it is returned as `inviteUrl` to pass on. Inviting an address again replaces its earlier invitation.',
        params: OrgParams,
        body: Type.Object({
          email: Type.String({ format: 'email', maxLength: 254 }),
          role: OrgRoleSchema,
          projectIds: Type.Optional(Nullable(Type.Array(Uuid, { maxItems: 1000, uniqueItems: true }))),
        }),
        response: { 201: Sent, ...errorResponses, 409: errorResponses[400] },
      },
    },
    async (req, reply) => {
      const orgId = req.params.orgId;
      const actorRole = await orgAccess(req, s, orgId, 'member:manage');
      const { role } = req.body;
      if (ROLE_RANK[role] > ROLE_RANK[actorRole]) throw forbidden('You cannot grant a role higher than your own');
      const ids = req.body.projectIds ?? null;
      if (ids && unrestricted(role)) throw new AppError('VALIDATION_FAILED', 'Owners and admins always see every project');
      if (ids?.length && (await s.prisma.project.count({ where: { id: { in: ids }, organizationId: orgId } })) !== ids.length)
        throw new AppError('VALIDATION_FAILED', 'Unknown project');
      const email = req.body.email.toLowerCase();
      const member = await s.prisma.membership.findFirst({ where: { organizationId: orgId, user: { email } } });
      if (member) throw new AppError('CONFLICT', 'This person is already a member');
      const data = {
        role,
        allProjects: ids === null,
        projectIds: ids ?? [],
        invitedById: req.principal?.kind === 'user' ? req.principal.userId : null,
        tokenHash: linkToken().hash, // replaced by issue(); never valid on its own
        expiresAt: new Date(),
        createdAt: new Date(),
      };
      const inv = await s.prisma.invitation.upsert({
        where: { organizationId_email: { organizationId: orgId, email } },
        create: { organizationId: orgId, email, ...data },
        update: data,
      });
      await audit(s.prisma, req, { organizationId: orgId, action: 'member.invited', targetType: 'invitation', targetId: inv.id, metadata: { email, role } });
      return reply.code(201).send(await issue(orgId, inv.id));
    },
  );

  app.post(
    '/organizations/:orgId/invitations/:invitationId/resend',
    { schema: { tags: ['members'], description: 'New link (the old one stops working), valid 7 days from now, e-mailed again.', params: InvParams, response: { 200: Sent, ...errorResponses } } },
    async (req) => {
      const actorRole = await orgAccess(req, s, req.params.orgId, 'member:manage');
      const inv = await s.prisma.invitation.findFirst({ where: { id: req.params.invitationId, organizationId: req.params.orgId } });
      if (!inv) throw notFound('Invitation');
      if (ROLE_RANK[inv.role] > ROLE_RANK[actorRole]) throw forbidden('You cannot grant a role higher than your own');
      await audit(s.prisma, req, { organizationId: req.params.orgId, action: 'member.invitation_resent', targetType: 'invitation', targetId: inv.id, metadata: { email: inv.email } });
      return issue(req.params.orgId, inv.id);
    },
  );

  app.delete(
    '/organizations/:orgId/invitations/:invitationId',
    { schema: { tags: ['members'], params: InvParams, response: { 204: Type.Null(), ...errorResponses } } },
    async (req, reply) => {
      await orgAccess(req, s, req.params.orgId, 'member:manage');
      const { count } = await s.prisma.invitation.deleteMany({ where: { id: req.params.invitationId, organizationId: req.params.orgId } });
      if (!count) throw notFound('Invitation');
      await audit(s.prisma, req, { organizationId: req.params.orgId, action: 'member.invitation_revoked', targetType: 'invitation', targetId: req.params.invitationId });
      return reply.code(204).send(null);
    },
  );

  // ---- the invitee's side (public: the link is the credential) ----
  const passwordAllowed = () => s.config.auth.passwordLogin || s.config.auth.oidc === null;
  async function byToken(token: string, req: Parameters<typeof publicLimit>[0]) {
    if (await publicLimit(req)) throw new AppError('RATE_LIMITED', 'Too many requests, try again later', { retryAfterSec: 60 });
    if (!TOKEN_RE.test(token)) throw notFound('Invitation');
    const inv = await s.prisma.invitation.findUnique({
      where: { tokenHash: sha256Hex(token) },
      include: { organization: { select: { name: true } }, invitedBy: { select: { name: true } } },
    });
    if (!inv || inv.expiresAt <= new Date()) throw new AppError('NOT_FOUND', 'This invitation link is invalid or has expired. Ask for a new one.');
    return inv;
  }

  app.get(
    '/auth/invitations/:token',
    {
      config: { public: true },
      schema: {
        tags: ['auth'],
        description: 'What an invitation link is for, so the page can ask for the right details.',
        params: TokenParams,
        response: {
          200: Type.Object({
            organizationName: Type.String(),
            email: Type.String(),
            role: OrgRoleSchema,
            invitedBy: Nullable(Type.String()),
            /** true: join with the existing account (no new password). */
            accountExists: Type.Boolean(),
            /** false: new accounts sign in with single sign-on only. */
            passwordAllowed: Type.Boolean(),
            expiresAt: Type.String({ format: 'date-time' }),
          }),
          ...errorResponses,
          429: errorResponses[400],
        },
      },
    },
    async (req) => {
      const inv = await byToken(req.params.token, req);
      const user = await s.prisma.user.findUnique({ where: { email: inv.email }, select: { id: true } });
      return {
        organizationName: inv.organization.name,
        email: inv.email,
        role: inv.role,
        invitedBy: inv.invitedBy?.name ?? null,
        accountExists: !!user,
        passwordAllowed: passwordAllowed(),
        expiresAt: inv.expiresAt.toISOString(),
      };
    },
  );

  app.post(
    '/auth/invitations/:token/accept',
    {
      config: { public: true },
      schema: {
        tags: ['auth'],
        description:
          'Accept an invitation. New accounts give a name and a password (or only a name with single sign-on only) and are signed in. Existing accounts join the organization and sign in as usual (`needsSignIn`), so two-factor sign-in still applies.',
        params: TokenParams,
        body: Type.Object({ name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })), password: Type.Optional(Type.String({ maxLength: 256 })) }),
        response: { 200: Type.Object({ organizationId: Uuid, needsSignIn: Type.Boolean(), me: Type.Optional(Me) }), ...errorResponses, 409: errorResponses[400], 429: errorResponses[400] },
      },
    },
    async (req, reply) => {
      const inv = await byToken(req.params.token, req);
      const existing = await s.prisma.user.findUnique({ where: { email: inv.email } });
      if (existing?.disabledAt) throw new AppError('FORBIDDEN', 'This account is disabled');
      let passwordHash: string | null = null;
      if (!existing) {
        if (!req.body.name?.trim()) throw new AppError('VALIDATION_FAILED', 'Enter your name');
        if (passwordAllowed()) {
          const problem = passwordProblem(req.body.password ?? '');
          if (problem) throw new AppError('VALIDATION_FAILED', problem);
          passwordHash = await hashPassword(req.body.password!);
        }
      }
      const userId = await s.prisma.$transaction(async (tx) => {
        // Deleting first makes the link single-use, also when two requests race.
        const { count } = await tx.invitation.deleteMany({ where: { id: inv.id, tokenHash: inv.tokenHash } });
        if (!count) throw new AppError('NOT_FOUND', 'This invitation link is invalid or has expired. Ask for a new one.');
        const user = existing ?? (await tx.user.create({ data: { email: inv.email, name: req.body.name!.trim(), passwordHash } }));
        const key = { organizationId_userId: { organizationId: inv.organizationId, userId: user.id } };
        if (!(await tx.membership.findUnique({ where: key }))) {
          const limited = !inv.allProjects && !unrestricted(inv.role);
          await tx.membership.create({ data: { organizationId: inv.organizationId, userId: user.id, role: inv.role, allProjects: !limited } });
          if (limited && inv.projectIds.length) {
            // Projects deleted since the invitation are skipped.
            const live = await tx.project.findMany({ where: { id: { in: inv.projectIds }, organizationId: inv.organizationId }, select: { id: true } });
            await tx.projectMember.createMany({ data: live.map((p) => ({ organizationId: inv.organizationId, userId: user.id, projectId: p.id })) });
          }
        }
        await audit(tx, req, {
          organizationId: inv.organizationId,
          action: 'member.joined',
          targetType: 'user',
          targetId: user.id,
          metadata: { email: inv.email, role: inv.role, invitedBy: inv.invitedById, newAccount: !existing },
        });
        return user.id;
      });
      // Only a brand-new password account is signed in here; everyone else signs in normally (password + 2FA, or SSO).
      if (!existing && passwordHash) {
        const session = await createSession(s.prisma, userId, s.config.sessionTtlHours, { ip: req.ip, userAgent: req.headers['user-agent'] });
        await s.prisma.user.update({ where: { id: userId }, data: { lastLoginAt: new Date() } });
        setSessionCookie(s, reply, session.token, session.expiresAt);
        return { organizationId: inv.organizationId, needsSignIn: false, me: await buildMe(s, userId, session.csrfToken) };
      }
      const signedInAsThem = req.principal?.kind === 'user' && req.principal.userId === userId;
      return { organizationId: inv.organizationId, needsSignIn: !signedInAsThem };
    },
  );
}
