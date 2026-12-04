import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { base32Decode, hotp, totpStep } from '@moooni/shared';
import { PASSWORD, call, createCtx, login, setupAdmin, type Ctx, type Session } from './helpers.ts';

/** TOTP two-factor sign-in (ADR 0029). */
let ctx: Ctx;
let admin: Session;
let user: Session;
let EMAIL = '';
let n = 0;

beforeAll(async () => (ctx = await createCtx()));
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  admin = await setupAdmin(ctx);
  EMAIL = `dev${++n}@acme.test`; // the login rate limit is per (ip, e-mail)
  await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/members`, { email: EMAIL, name: 'Dev', password: PASSWORD, role: 'DEVELOPER' });
  user = await login(ctx, EMAIL);
});

/** Code for `offset` steps from now (the server accepts -1..+1, each step once). */
const codeFor = (secret: string, offset = 0) => hotp(base32Decode(secret), totpStep(Date.now()) + offset);
const passwordLogin = () => ctx.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: EMAIL, password: PASSWORD } });
const verify = (mfaToken: string, code: string) => ctx.app.inject({ method: 'POST', url: '/api/v1/auth/mfa/verify', payload: { mfaToken, code } });
/** Lets the next code of the current step be accepted again (tests run within one 30 s step). */
const forgetLastStep = () => ctx.s.prisma.user.update({ where: { email: EMAIL }, data: { totpLastStep: null } });

async function enable(s: Session = user) {
  expect((await call(ctx, s, 'POST', '/api/v1/auth/mfa/totp/setup', {})).statusCode).toBe(400); // password required
  const setup = await call(ctx, s, 'POST', '/api/v1/auth/mfa/totp/setup', { password: PASSWORD });
  expect(setup.statusCode, setup.body).toBe(200);
  const { secret, otpauthUri } = setup.json();
  expect(otpauthUri).toContain(`secret=${secret}`);
  expect((await call(ctx, s, 'POST', '/api/v1/auth/mfa/totp/enable', { code: '000000' === codeFor(secret) ? '111111' : '000000' })).statusCode).toBe(400);
  const on = await call(ctx, s, 'POST', '/api/v1/auth/mfa/totp/enable', { code: codeFor(secret) });
  expect(on.statusCode, on.body).toBe(200);
  // Stored encrypted, never in clear.
  const row = await ctx.s.prisma.user.findUniqueOrThrow({ where: { id: s.userId } });
  expect(row.totpSecret).not.toContain(secret);
  return { secret, recoveryCodes: on.json().recoveryCodes as string[] };
}

describe('two-factor sign-in', () => {
  it('enables with a code, signs out other sessions, and then asks for a code after the password', async () => {
    const other = await login(ctx, EMAIL);
    const { secret, recoveryCodes } = await enable();
    expect(recoveryCodes).toHaveLength(10);
    expect(recoveryCodes[0]).toMatch(/^[a-z2-7]{5}-[a-z2-7]{5}$/);
    expect((await call(ctx, other, 'GET', '/api/v1/auth/me')).statusCode).toBe(401);
    expect((await call(ctx, user, 'GET', '/api/v1/auth/me')).json().user.mfaEnabled).toBe(true);
    expect((await call(ctx, user, 'GET', '/api/v1/auth/mfa')).json()).toEqual({ enabled: true, available: true, recoveryCodesLeft: 10 });

    const first = await passwordLogin();
    expect(first.json()).toEqual({ mfaRequired: true, mfaToken: expect.any(String) });
    expect(first.cookies.find((c) => c.name === 'moooni_session')).toBeUndefined();
    expect((await verify(first.json().mfaToken, '123456' === codeFor(secret, 1) ? '654321' : '123456')).statusCode).toBe(401);
    const ok = await verify(first.json().mfaToken, codeFor(secret, 1));
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().user.email).toBe(EMAIL);
    expect(ok.cookies.find((c) => c.name === 'moooni_session')).toBeDefined();
    // The challenge is used up, and the same code does not work twice.
    expect((await verify(first.json().mfaToken, codeFor(secret, 1))).statusCode).toBe(401);
    expect((await verify((await passwordLogin()).json().mfaToken, codeFor(secret, 1))).statusCode).toBe(401);
  });

  it('accepts each recovery code once', async () => {
    const { recoveryCodes } = await enable();
    const r1 = await verify((await passwordLogin()).json().mfaToken, recoveryCodes[3]!.toUpperCase().replace('-', ' '));
    expect(r1.statusCode, r1.body).toBe(200);
    expect((await verify((await passwordLogin()).json().mfaToken, recoveryCodes[3]!)).statusCode).toBe(401);
    expect((await call(ctx, user, 'GET', '/api/v1/auth/mfa')).json().recoveryCodesLeft).toBe(9);
    const audit = await ctx.s.prisma.auditLog.findMany({ where: { targetId: user.userId, action: { startsWith: 'user.mfa' } }, orderBy: { createdAt: 'asc' } });
    expect(audit.map((a) => a.action)).toEqual(['user.mfa_enabled', 'user.mfa_recovery_code_used']);
  });

  it('allows five attempts per sign-in, and one winner when two requests race', async () => {
    const { secret } = await enable();
    const { mfaToken } = (await passwordLogin()).json();
    const wrong = codeFor(secret, 1) === '999999' ? '888888' : '999999';
    for (let i = 0; i < 5; i++) expect((await verify(mfaToken, wrong)).statusCode).toBe(401);
    const sixth = await verify(mfaToken, codeFor(secret, 1));
    expect(sixth.statusCode).toBe(401);
    expect(sixth.json().error.message).toContain('expired');

    await forgetLastStep();
    const race = (await passwordLogin()).json().mfaToken;
    const results = await Promise.all([verify(race, codeFor(secret, 1)), verify(race, codeFor(secret, 0))]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 401]);
  });

  it('limits code guesses per account across sign-ins', async () => {
    const { secret } = await enable();
    const wrong = codeFor(secret, 1) === '999999' ? '888888' : '999999';
    for (let round = 0; round < 2; round++) {
      const { mfaToken } = (await passwordLogin()).json();
      for (let i = 0; i < 5; i++) expect((await verify(mfaToken, wrong)).statusCode).toBe(401);
    }
    const limited = await verify((await passwordLogin()).json().mfaToken, codeFor(secret, 1));
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('turns off with a code, and replaces recovery codes', async () => {
    const { secret, recoveryCodes } = await enable();
    const fresh = await call(ctx, user, 'POST', '/api/v1/auth/mfa/recovery-codes', { code: recoveryCodes[0] });
    expect(fresh.statusCode).toBe(200);
    expect(fresh.json().recoveryCodes).not.toContain(recoveryCodes[1]);
    expect((await call(ctx, user, 'POST', '/api/v1/auth/mfa/totp/disable', { code: recoveryCodes[1] })).statusCode).toBe(400);
    expect((await call(ctx, user, 'POST', '/api/v1/auth/mfa/totp/disable', { code: codeFor(secret, 1) })).statusCode).toBe(204);
    expect((await passwordLogin()).json().user.email).toBe(EMAIL);
    expect(await ctx.s.prisma.mfaRecoveryCode.count()).toBe(0);
  });

  it('lets a super administrator reset a user who lost their device', async () => {
    await enable();
    expect((await call(ctx, user, 'DELETE', `/api/v1/admin/users/${user.userId}/mfa`)).statusCode).toBe(403);
    expect((await call(ctx, admin, 'DELETE', `/api/v1/admin/users/${user.userId}/mfa`)).statusCode).toBe(204);
    expect((await passwordLogin()).json().user.mfaEnabled).toBe(false);
    expect(await ctx.s.prisma.auditLog.count({ where: { action: 'user.mfa_reset', targetId: user.userId } })).toBe(1);
  });
});
