import { Type } from '@fastify/type-provider-typebox';
import type { Mailer } from '@moooni/notifications';
import { sha256Hex } from '@moooni/shared';
import { AppError } from '../util.ts';
import type { App, Services } from '../types.ts';
import { errorResponses } from '../schemas.ts';
import { audit } from '../services/audit.ts';
import { hashPassword, passwordProblem } from '../services/passwords.ts';
import { limit, perAddressLimit } from '../services/rate-limits.ts';
import { RESET_TTL_MS, TOKEN_RE, linkToken, passwordResetMail } from '../services/account-mail.ts';
import type { BrandingService } from '../services/branding.ts';

/**
 * "Forgot password" (ADR 0037): a one-hour, one-time link by e-mail. The request answers the same whether or not the
 * address has an account, and the e-mail is sent after the answer, so neither the reply nor its timing tells.
 * Setting the new password signs out every session; two-factor sign-in stays on.
 */
export async function passwordResetRoutes(app: App, s: Services, brand: BrandingService, mailer: Mailer | null): Promise<void> {
  const requestLimit = perAddressLimit(s.limiter, 'reset-request', 1 / 3, 5); // 5 at once, then one per 3 minutes per address
  const confirmLimit = perAddressLimit(s.limiter, 'reset-confirm', 10, 20);
  const perEmail = limit(s.limiter, 'reset-email', 3 / 60, 3); // 3 links per address per hour
  const unavailable = () => new AppError('CONFLICT', 'Password reset by e-mail is not set up on this server. Ask an administrator to set a new password for you.');

  app.post(
    '/auth/password-reset',
    {
      config: { public: true },
      schema: {
        tags: ['auth'],
        description:
          'Ask for a password reset link by e-mail (valid one hour). Answers 202 whether or not the address has an account. 409 when the server has no SMTP.',
        body: Type.Object({ email: Type.String({ format: 'email', maxLength: 254 }) }),
        response: { 202: Type.Object({}), ...errorResponses, 409: errorResponses[400], 429: errorResponses[400] },
      },
    },
    async (req, reply) => {
      if (!mailer) throw unavailable();
      if (await requestLimit(req)) throw new AppError('RATE_LIMITED', 'Too many requests, try again in a few minutes', { retryAfterSec: 180 });
      const email = req.body.email.toLowerCase();
      // At most 3 links per address per hour; over that the answer is the same, but nothing is sent.
      const quiet = (await perEmail(email)) > 0;
      void (async () => {
        if (quiet) return;
        const user = await s.prisma.user.findUnique({ where: { email } });
        // Accounts that may not sign in with a password get no link (disabled, or password sign-in is off for them).
        const passwordUsable = s.config.auth.passwordLogin || s.config.auth.oidc === null || user?.isSuperAdmin;
        if (!user || user.disabledAt || !passwordUsable) return;
        const { token, hash } = linkToken();
        await s.prisma.$transaction(async (tx) => {
          // One request per account at a time, so only the newest link works even when requests overlap.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'moooni-pwreset:' + user.id}))`;
          await tx.passwordReset.deleteMany({ where: { userId: user.id } });
          await tx.passwordReset.create({ data: { id: hash, userId: user.id, expiresAt: new Date(Date.now() + RESET_TTL_MS) } });
        });
        const b = (await brand.get()).branding.productName;
        const url = `${s.config.publicUrl.replace(/\/$/, '')}/reset-password/${token}`;
        await mailer.send({ to: user.email, brand: b, ...passwordResetMail({ brand: b, url }) });
      })().catch((err) => s.logger.warn({ err }, 'password reset e-mail failed'));
      return reply.code(202).send({});
    },
  );

  app.post(
    '/auth/password-reset/confirm',
    {
      config: { public: true },
      schema: {
        tags: ['auth'],
        description: 'Set a new password with a reset link token. Every session of the account is signed out; sign in again afterwards.',
        body: Type.Object({ token: Type.String({ maxLength: 64 }), password: Type.String({ maxLength: 256 }) }),
        response: { 204: Type.Null(), ...errorResponses, 429: errorResponses[400] },
      },
    },
    async (req, reply) => {
      if (await confirmLimit(req)) throw new AppError('RATE_LIMITED', 'Too many requests, try again later', { retryAfterSec: 60 });
      const invalid = () => new AppError('BAD_REQUEST', 'This reset link is invalid, used or expired. Ask for a new one.');
      if (!TOKEN_RE.test(req.body.token)) throw invalid();
      const problem = passwordProblem(req.body.password);
      if (problem) throw new AppError('VALIDATION_FAILED', problem);
      const reset = await s.prisma.passwordReset.findUnique({ where: { id: sha256Hex(req.body.token) }, include: { user: true } });
      if (!reset || reset.expiresAt <= new Date() || reset.user.disabledAt) throw invalid();
      const passwordHash = await hashPassword(req.body.password);
      await s.prisma.$transaction(async (tx) => {
        // Deleting first makes the link single-use, also when two requests race.
        const { count } = await tx.passwordReset.deleteMany({ where: { id: reset.id } });
        if (!count) throw invalid();
        await tx.passwordReset.deleteMany({ where: { userId: reset.userId } });
        await tx.user.update({ where: { id: reset.userId }, data: { passwordHash } });
        await tx.session.deleteMany({ where: { userId: reset.userId } });
        await audit(tx, req, { organizationId: null, action: 'user.password_reset', targetType: 'user', targetId: reset.userId });
      });
      return reply.code(204).send(null);
    },
  );
}
