import { Type } from '@fastify/type-provider-typebox';
import { sha256Hex } from '@moooni/shared';
import type { App, Services } from '../types.ts';
import { createSession } from '../services/sessions.ts';
import { audit } from '../services/audit.ts';
import { OIDC_CALLBACK_PATH, OIDC_STATE_COOKIE, OidcClient, safeReturnTo, type OidcProfile } from '../services/oidc.ts';
import { setSessionCookie } from './auth.ts';
import { perAddressLimit } from '../services/rate-limits.ts';

const STATE_TTL_MS = 10 * 60_000;

/** Why an SSO sign-in was refused; the login page explains each code. */
type SsoError = 'sso_failed' | 'sso_no_account' | 'sso_domain' | 'sso_email_unverified' | 'sso_disabled';
class SsoRefused extends Error {
  readonly code: SsoError;
  constructor(code: SsoError, message: string) {
    super(message);
    this.code = code;
  }
}

/** OpenID Connect single sign-on (ADR 0028). */
export async function ssoRoutes(app: App, s: Services, opts: { passwordReset: boolean } = { passwordReset: false }): Promise<void> {
  // Public: every start stores a pending sign-in. 30 per 5 minutes per address, like password sign-in.
  const startLimit = perAddressLimit(s.limiter, 'sso-start', 6, 30);
  const cfg = s.config.auth.oidc;
  const oidc = cfg ? new OidcClient(cfg, s.config.publicUrl) : null;

  app.get(
    '/auth/providers',
    {
      config: { public: true },
      schema: {
        tags: ['auth'],
        description: 'Sign-in methods offered on the login page.',
        response: {
          200: Type.Object({
            passwordLogin: Type.Boolean(),
            /** "Forgot password?" works (SMTP is configured). */
            passwordReset: Type.Boolean(),
            oidc: Type.Union([Type.Object({ displayName: Type.String(), startUrl: Type.String() }), Type.Null()]),
          }),
        },
      },
    },
    async () => ({
      passwordLogin: s.config.auth.passwordLogin,
      passwordReset: opts.passwordReset,
      oidc: cfg ? { displayName: cfg.displayName, startUrl: '/api/v1/auth/oidc/start' } : null,
    }),
  );

  if (!oidc || !cfg) return;

  app.get(
    '/auth/oidc/start',
    {
      config: { public: true },
      schema: {
        tags: ['auth'],
        description: 'Redirects the browser to the identity provider.',
        querystring: Type.Object({ returnTo: Type.Optional(Type.String({ maxLength: 1000 })) }),
      },
    },
    async (req, reply) => {
      // A browser follows this link: send it back to the login page with a message rather than a JSON error.
      if (await startLimit(req)) return reply.header('retry-after', '60').redirect('/login?error=sso_rate_limited', 303);
      let started;
      try {
        started = await oidc.start();
      } catch (err) {
        req.log.error({ err }, 'OIDC discovery failed');
        return reply.redirect('/login?error=sso_failed', 303);
      }
      await s.prisma.oidcLoginState.deleteMany({ where: { expiresAt: { lt: new Date() } } });
      await s.prisma.oidcLoginState.create({
        data: {
          id: sha256Hex(started.state),
          codeVerifier: started.codeVerifier,
          nonce: started.nonce,
          returnTo: safeReturnTo(req.query.returnTo),
          expiresAt: new Date(Date.now() + STATE_TTL_MS),
        },
      });
      // Binds the sign-in to this browser: a callback URL handed to someone else does not log them in.
      reply.setCookie(OIDC_STATE_COOKIE, started.state, {
        path: OIDC_CALLBACK_PATH,
        httpOnly: true,
        sameSite: 'lax',
        secure: s.config.cookieSecure,
        maxAge: STATE_TTL_MS / 1000,
      });
      return reply.redirect(started.url.toString(), 303);
    },
  );

  app.get(
    '/auth/oidc/callback',
    {
      config: { public: true },
      schema: {
        tags: ['auth'],
        description: 'Return address for the identity provider; signs in and redirects into the app.',
        querystring: Type.Object({ state: Type.Optional(Type.String({ maxLength: 512 })) }, { additionalProperties: true }),
      },
    },
    async (req, reply) => {
      const cookieState = req.cookies[OIDC_STATE_COOKIE];
      reply.clearCookie(OIDC_STATE_COOKIE, { path: OIDC_CALLBACK_PATH });
      const state = req.query.state;
      try {
        if (!state || !cookieState || state !== cookieState) throw new SsoRefused('sso_failed', 'state missing or not from this browser');
        const pending = await s.prisma.oidcLoginState.findUnique({ where: { id: sha256Hex(state) } });
        // Single use: whoever deletes the row owns the sign-in.
        const { count } = await s.prisma.oidcLoginState.deleteMany({ where: { id: sha256Hex(state) } });
        if (!pending || !count || pending.expiresAt < new Date()) throw new SsoRefused('sso_failed', 'unknown, used or expired state');
        let profile: OidcProfile;
        try {
          profile = await oidc.finish(new URL(req.url, s.config.publicUrl), { state, nonce: pending.nonce, codeVerifier: pending.codeVerifier });
        } catch (err) {
          req.log.warn({ err }, 'OIDC code exchange or token validation failed');
          throw new SsoRefused('sso_failed', 'token exchange failed');
        }
        const userId = await resolveUser(s, req, profile);
        const session = await createSession(s.prisma, userId, s.config.sessionTtlHours, { ip: req.ip, userAgent: req.headers['user-agent'] });
        await s.prisma.user.update({ where: { id: userId }, data: { lastLoginAt: new Date() } });
        setSessionCookie(s, reply, session.token, session.expiresAt);
        return reply.redirect(pending.returnTo, 303);
      } catch (err) {
        if (!(err instanceof SsoRefused)) throw err;
        req.log.info({ reason: err.message, code: err.code }, 'SSO sign-in refused');
        return reply.redirect(`/login?error=${err.code}`, 303);
      }
    },
  );

  /** Finds the user for an identity: linked identity, else verified e-mail match, else (optionally) a new user. */
  async function resolveUser(s: Services, req: Parameters<typeof audit>[1], p: OidcProfile): Promise<string> {
    const c = cfg!;
    if (c.allowedDomains.length && !(p.email && c.allowedDomains.includes(p.email.split('@')[1] ?? '')))
      throw new SsoRefused('sso_domain', `e-mail domain not allowed: ${p.email ?? '(none)'}`);
    const linked = await s.prisma.userIdentity.findUnique({ where: { issuer_subject: { issuer: p.issuer, subject: p.subject } }, include: { user: true } });
    if (linked) {
      if (linked.user.disabledAt) throw new SsoRefused('sso_disabled', 'user disabled');
      await s.prisma.userIdentity.update({ where: { id: linked.id }, data: { lastLoginAt: new Date(), email: p.email } });
      return linked.userId;
    }
    if (!p.email) throw new SsoRefused('sso_no_account', 'provider returned no e-mail address');
    if (c.requireVerifiedEmail && !p.emailVerified) throw new SsoRefused('sso_email_unverified', `unverified e-mail ${p.email}`);
    const existing = await s.prisma.user.findUnique({ where: { email: p.email } });
    if (existing) {
      if (existing.disabledAt) throw new SsoRefused('sso_disabled', 'user disabled');
      await s.prisma.userIdentity.create({ data: { userId: existing.id, issuer: p.issuer, subject: p.subject, email: p.email, lastLoginAt: new Date() } });
      await audit(s.prisma, req, { organizationId: null, action: 'user.sso_linked', targetType: 'user', targetId: existing.id, metadata: { issuer: p.issuer } });
      return existing.id;
    }
    if (!c.autoCreateUsers) throw new SsoRefused('sso_no_account', `no account for ${p.email}`);
    const org = c.defaultOrganization ? await s.prisma.organization.findUnique({ where: { slug: c.defaultOrganization } }) : null;
    if (c.defaultOrganization && !org) req.log.warn({ slug: c.defaultOrganization }, 'OIDC_DEFAULT_ORGANIZATION not found; new user joins no organization');
    const user = await s.prisma.user.create({
      data: {
        email: p.email,
        name: p.name ?? p.email.split('@')[0]!,
        passwordHash: null,
        identities: { create: { issuer: p.issuer, subject: p.subject, email: p.email, lastLoginAt: new Date() } },
        ...(org ? { memberships: { create: { organizationId: org.id, role: c.defaultRole } } } : {}),
      },
    });
    await audit(s.prisma, req, {
      organizationId: org?.id ?? null,
      action: 'user.sso_created',
      targetType: 'user',
      targetId: user.id,
      metadata: { issuer: p.issuer, email: p.email, role: org ? c.defaultRole : null },
    });
    return user.id;
  }
}
