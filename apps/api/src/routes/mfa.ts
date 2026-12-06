import { Type } from '@fastify/type-provider-typebox';
import { AppError, SecretBox, newTotpSecret, otpauthUri, sha256Hex } from '@moooni/shared';
import { limit } from '../services/rate-limits.ts';
import type { App, Services } from '../types.ts';
import { IdParams, Me, errorResponses } from '../schemas.ts';
import { requireSuperAdmin, requireUser } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';
import { verifyPassword } from '../services/passwords.ts';
import { createSession } from '../services/sessions.ts';
import { CHALLENGE_ATTEMPTS, replaceRecoveryCodes, verifySecondFactor } from '../services/mfa.ts';
import { buildMe, setSessionCookie } from './auth.ts';
import { notFound } from '../util.ts';
import type { BrandingService } from '../services/branding.ts';

const Code = Type.String({ minLength: 6, maxLength: 32, description: '6-digit authenticator code or a recovery code' });
const RecoveryCodes = Type.Object({ recoveryCodes: Type.Array(Type.String(), { description: 'Shown once; each works once.' }) });

/** TOTP two-factor sign-in (ADR 0029). */
export async function mfaRoutes(app: App, s: Services, brand: BrandingService): Promise<void> {
  const box = s.config.encryptionKey ? new SecretBox(s.config.encryptionKey) : null;
  const needBox = () => {
    if (!box) throw new AppError('BAD_REQUEST', 'Two-factor sign-in needs MOOONI_ENCRYPTION_KEY to be configured');
    return box;
  };
  // 30 codes per 5 minutes per address, 10 per 5 minutes per account (ADR 0040: shared across replicas).
  const verifyPerAddress = limit(s.limiter, 'mfa-address', 6, 30);
  const verifyPerAccount = limit(s.limiter, 'mfa-account', 2, 10);

  app.get(
    '/auth/mfa',
    {
      schema: {
        tags: ['auth'],
        response: { 200: Type.Object({ enabled: Type.Boolean(), available: Type.Boolean(), recoveryCodesLeft: Type.Integer() }), ...errorResponses },
      },
    },
    async (req) => {
      const p = requireUser(req);
      const user = await s.prisma.user.findUniqueOrThrow({ where: { id: p.userId } });
      const left = await s.prisma.mfaRecoveryCode.count({ where: { userId: p.userId, usedAt: null } });
      return { enabled: user.totpEnabledAt !== null, available: box !== null, recoveryCodesLeft: user.totpEnabledAt ? left : 0 };
    },
  );

  app.post(
    '/auth/mfa/totp/setup',
    {
      schema: {
        tags: ['auth'],
        description: 'Start enabling an authenticator app: returns a new secret. Accounts with a password must confirm it.',
        body: Type.Object({ password: Type.Optional(Type.String({ maxLength: 256 })) }),
        response: { 200: Type.Object({ secret: Type.String(), otpauthUri: Type.String() }), ...errorResponses, 409: errorResponses[400] },
      },
    },
    async (req) => {
      const p = requireUser(req);
      const b = needBox();
      const user = await s.prisma.user.findUniqueOrThrow({ where: { id: p.userId } });
      if (user.totpEnabledAt) throw new AppError('CONFLICT', 'Two-factor sign-in is already enabled');
      if (user.passwordHash && !(req.body.password && (await verifyPassword(user.passwordHash, req.body.password))))
        throw new AppError('BAD_REQUEST', 'Current password is incorrect');
      const secret = newTotpSecret();
      await s.prisma.user.update({ where: { id: user.id }, data: { totpSecret: b.encrypt(secret), totpLastStep: null } });
      return { secret, otpauthUri: otpauthUri((await brand.get()).branding.productName, user.email, secret) };
    },
  );

  app.post(
    '/auth/mfa/totp/enable',
    {
      schema: {
        tags: ['auth'],
        description: 'Finish enabling with a code from the app. Returns recovery codes; other sessions are signed out.',
        body: Type.Object({ code: Type.String({ pattern: '^[0-9]{6}$' }) }),
        response: { 200: RecoveryCodes, ...errorResponses, 409: errorResponses[400] },
      },
    },
    async (req) => {
      const p = requireUser(req);
      const b = needBox();
      const user = await s.prisma.user.findUniqueOrThrow({ where: { id: p.userId } });
      if (user.totpEnabledAt) throw new AppError('CONFLICT', 'Two-factor sign-in is already enabled');
      if (!user.totpSecret) throw new AppError('BAD_REQUEST', 'Start the setup first');
      if (!(await verifySecondFactor(s.prisma, b, user, req.body.code))) throw new AppError('BAD_REQUEST', 'The code is not valid; check the time on your device');
      await s.prisma.user.update({ where: { id: user.id }, data: { totpEnabledAt: new Date() } });
      const recoveryCodes = await replaceRecoveryCodes(s.prisma, user.id);
      await s.prisma.session.deleteMany({ where: { userId: user.id, id: { not: p.sessionId } } });
      await audit(s.prisma, req, { organizationId: null, action: 'user.mfa_enabled', targetType: 'user', targetId: user.id });
      return { recoveryCodes };
    },
  );

  const enabledUser = async (userId: string) => {
    const user = await s.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!user.totpEnabledAt) throw new AppError('BAD_REQUEST', 'Two-factor sign-in is not enabled');
    return user;
  };

  app.post(
    '/auth/mfa/totp/disable',
    {
      schema: {
        tags: ['auth'],
        description: 'Turn two-factor sign-in off (needs a current code or a recovery code).',
        body: Type.Object({ code: Code }),
        response: { 204: Type.Null(), ...errorResponses },
      },
    },
    async (req, reply) => {
      const p = requireUser(req);
      const user = await enabledUser(p.userId);
      if (!(await verifySecondFactor(s.prisma, needBox(), user, req.body.code))) throw new AppError('BAD_REQUEST', 'The code is not valid');
      await s.prisma.$transaction([
        s.prisma.user.update({ where: { id: user.id }, data: { totpSecret: null, totpEnabledAt: null, totpLastStep: null } }),
        s.prisma.mfaRecoveryCode.deleteMany({ where: { userId: user.id } }),
      ]);
      await audit(s.prisma, req, { organizationId: null, action: 'user.mfa_disabled', targetType: 'user', targetId: user.id });
      return reply.code(204).send(null);
    },
  );

  app.post(
    '/auth/mfa/recovery-codes',
    {
      schema: {
        tags: ['auth'],
        description: 'Replace all recovery codes (needs a current code or a recovery code).',
        body: Type.Object({ code: Code }),
        response: { 200: RecoveryCodes, ...errorResponses },
      },
    },
    async (req) => {
      const p = requireUser(req);
      const user = await enabledUser(p.userId);
      if (!(await verifySecondFactor(s.prisma, needBox(), user, req.body.code))) throw new AppError('BAD_REQUEST', 'The code is not valid');
      const recoveryCodes = await replaceRecoveryCodes(s.prisma, user.id);
      await audit(s.prisma, req, { organizationId: null, action: 'user.mfa_recovery_codes_replaced', targetType: 'user', targetId: user.id });
      return { recoveryCodes };
    },
  );

  app.post(
    '/auth/mfa/verify',
    {
      config: { public: true },
      schema: {
        tags: ['auth'],
        description: 'Second step of a password sign-in that answered `mfaRequired`.',
        body: Type.Object({ mfaToken: Type.String({ minLength: 10, maxLength: 128 }), code: Code }),
        response: { 200: Me, ...errorResponses, 429: errorResponses[400] },
      },
    },
    async (req, reply) => {
      const wait = await verifyPerAddress(req.ip);
      if (wait) throw new AppError('RATE_LIMITED', 'Too many attempts, try again later', { retryAfterSec: wait });
      const id = sha256Hex(req.body.mfaToken);
      const expired = new AppError('UNAUTHENTICATED', 'The sign-in expired; sign in again');
      // Count the attempt first (conditional), so parallel guesses cannot exceed the limit.
      const { count } = await s.prisma.mfaChallenge.updateMany({
        where: { id, attempts: { lt: CHALLENGE_ATTEMPTS }, expiresAt: { gt: new Date() } },
        data: { attempts: { increment: 1 } },
      });
      if (!count) {
        await s.prisma.mfaChallenge.deleteMany({ where: { id } });
        throw expired;
      }
      const challenge = await s.prisma.mfaChallenge.findUnique({ where: { id }, include: { user: true } });
      if (!challenge || challenge.user.disabledAt || !challenge.user.totpEnabledAt) throw expired;
      // Per account too: every password sign-in opens a new challenge, so without this the guesses would only be
      // bounded by the password sign-in limit. 10 codes per 5 minutes per account.
      const userWait = await verifyPerAccount(challenge.userId);
      if (userWait) throw new AppError('RATE_LIMITED', 'Too many attempts, try again later', { retryAfterSec: userWait });
      const method = await verifySecondFactor(s.prisma, needBox(), challenge.user, req.body.code);
      if (!method) throw new AppError('UNAUTHENTICATED', 'The code is not valid');
      // Single use: only the request that deletes the challenge signs in.
      const { count: won } = await s.prisma.mfaChallenge.deleteMany({ where: { id } });
      if (!won) throw expired;
      if (method === 'recovery')
        await audit(s.prisma, req, { organizationId: null, action: 'user.mfa_recovery_code_used', targetType: 'user', targetId: challenge.userId });
      const session = await createSession(s.prisma, challenge.userId, s.config.sessionTtlHours, { ip: req.ip, userAgent: req.headers['user-agent'] });
      await s.prisma.user.update({ where: { id: challenge.userId }, data: { lastLoginAt: new Date() } });
      setSessionCookie(s, reply, session.token, session.expiresAt);
      return buildMe(s, challenge.userId, session.csrfToken);
    },
  );

  app.delete(
    '/admin/users/:userId/mfa',
    {
      schema: {
        tags: ['admin'],
        description: 'Reset a user\'s two-factor sign-in (lost device and recovery codes). Super administrators only.',
        params: IdParams('userId'),
        response: { 204: Type.Null(), ...errorResponses },
      },
    },
    async (req, reply) => {
      requireSuperAdmin(req);
      const user = await s.prisma.user.findUnique({ where: { id: req.params.userId } });
      if (!user) throw notFound('User');
      await s.prisma.$transaction([
        s.prisma.user.update({ where: { id: user.id }, data: { totpSecret: null, totpEnabledAt: null, totpLastStep: null } }),
        s.prisma.mfaRecoveryCode.deleteMany({ where: { userId: user.id } }),
        s.prisma.mfaChallenge.deleteMany({ where: { userId: user.id } }),
      ]);
      await audit(s.prisma, req, { organizationId: null, action: 'user.mfa_reset', targetType: 'user', targetId: user.id, metadata: { email: user.email } });
      return reply.code(204).send(null);
    },
  );
}
