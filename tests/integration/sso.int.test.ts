import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PASSWORD, call, createCtx, login, setupAdmin, type Ctx, type Session } from './helpers.ts';
import { startTestIdp } from './oidc-idp.ts';

/** OpenID Connect single sign-on (ADR 0028) against a real provider (`oidc-provider`). */
const PUBLIC_URL = 'http://moooni.test';
const CLIENT = { clientId: 'moooni', clientSecret: 'test-client-secret-0123456789' };
const accounts = {
  alice: { email: 'alice@corp.test', email_verified: true, name: 'Alice' },
  bob: { email: 'bob@corp.test', email_verified: true, name: 'Bob' },
  carol: { email: 'carol@corp.test', email_verified: false, name: 'Carol' },
  eve: { email: 'eve@evil.test', email_verified: true, name: 'Eve' },
  dan: { email: 'dan@corp.test', email_verified: true, name: 'Dan' },
};
let idp: Awaited<ReturnType<typeof startTestIdp>>;
beforeAll(async () => (idp = await startTestIdp({ redirectUri: `${PUBLIC_URL}/api/v1/auth/oidc/callback`, ...CLIENT, accounts })));
afterAll(() => idp.close());

const ssoEnv = (extra: Record<string, string> = {}) => ({
  PUBLIC_URL,
  OIDC_ISSUER: idp.issuer,
  OIDC_CLIENT_ID: CLIENT.clientId,
  OIDC_CLIENT_SECRET: CLIENT.clientSecret,
  OIDC_ALLOW_INSECURE_HTTP: 'true',
  OIDC_DISPLAY_NAME: 'Corp SSO',
  ...extra,
});

/** Browser round trip: Moooni → provider (sign in as `who`) → Moooni callback. Returns the callback response. */
let nextAddress = 1;
async function sso(ctx: Ctx, who: string, returnTo = '/') {
  // A fresh client address per round trip, so the per-address limit on starts does not affect other tests.
  const remoteAddress = `198.51.100.${nextAddress++ % 250}`;
  const start = await ctx.app.inject({ method: 'GET', url: `/api/v1/auth/oidc/start?returnTo=${encodeURIComponent(returnTo)}`, remoteAddress });
  expect(start.statusCode, start.body).toBe(303);
  const state = start.cookies.find((c) => c.name === 'moooni_oidc')!;
  expect(state).toMatchObject({ httpOnly: true, path: '/api/v1/auth/oidc/callback' });
  const cb = await idp.authorize(String(start.headers.location), who);
  const callbackPath = cb.pathname + cb.search;
  const res = await ctx.app.inject({ method: 'GET', url: callbackPath, cookies: { moooni_oidc: state.value } });
  return Object.assign(res, { callbackPath, stateCookie: state.value });
}
const me = async (ctx: Ctx, res: { cookies: { name: string; value: string }[] }) => {
  const session = res.cookies.find((c) => c.name === 'moooni_session');
  expect(session, 'session cookie').toBeDefined();
  return (await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/me', cookies: { moooni_session: session!.value } })).json();
};

describe('OIDC SSO with automatic user creation', () => {
  let ctx: Ctx;
  let admin: Session;
  beforeAll(async () => {
    ctx = await createCtx(
      ssoEnv({ OIDC_AUTO_CREATE_USERS: 'true', OIDC_DEFAULT_ORGANIZATION: 'acme', OIDC_DEFAULT_ROLE: 'DEVELOPER', OIDC_ALLOWED_EMAIL_DOMAINS: 'corp.test', PASSWORD_LOGIN: 'false' }),
    );
  });
  afterAll(() => ctx.close());
  beforeEach(async () => {
    await ctx.reset();
    admin = await setupAdmin(ctx); // super administrator: password sign-in stays available (break-glass)
  });

  it('tells the login page which methods exist', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/providers' });
    expect(r.json()).toEqual({ passwordLogin: false, passwordReset: false, oidc: { displayName: 'Corp SSO', startUrl: '/api/v1/auth/oidc/start' } });
  });

  it('limits sign-in starts per address and sends the browser back to the login page', async () => {
    const start = () => ctx.app.inject({ method: 'GET', url: '/api/v1/auth/oidc/start', remoteAddress: '203.0.113.9' });
    for (let i = 0; i < 30; i++) expect(String((await start()).headers.location), `start ${i + 1}`).not.toContain('/login');
    const limited = await start();
    expect(limited.statusCode).toBe(303);
    expect(limited.headers.location).toBe('/login?error=sso_rate_limited');
    // Each start stores a pending sign-in: the limit bounds how many one address can create.
    expect(await ctx.s.prisma.oidcLoginState.count()).toBeLessThanOrEqual(30 + 20);
  });

  it('returns only to same-site paths after sign-in (no open redirect)', async () => {
    // Browsers strip tabs and newlines from URLs: '/\t/evil.com' would become '//evil.com'.
    for (const evil of ['//evil.com', '/\\evil.com', '/\t/evil.com', '/\n/evil.com', '/\r/evil.com', '/ /evil.com', 'https://evil.com', 'evil.com', '/\\/evil.com']) {
      const r = await sso(ctx, 'alice', evil);
      expect(r.headers.location, JSON.stringify(evil)).toBe('/');
    }
    expect((await sso(ctx, 'alice', '/logs?q=a%20b')).headers.location).toBe('/logs?q=a%20b');
  });

  it('creates the user on first sign-in, in the default organization, and reuses the identity afterwards', async () => {
    const first = await sso(ctx, 'alice', '/issues?status=open');
    expect(first.statusCode).toBe(303);
    expect(first.headers.location).toBe('/issues?status=open');
    const m = await me(ctx, first);
    expect(m.user).toMatchObject({ email: 'alice@corp.test', name: 'Alice', isSuperAdmin: false });
    expect(m.organizations).toEqual([expect.objectContaining({ slug: 'acme', role: 'DEVELOPER' })]);

    const again = await sso(ctx, 'alice');
    expect((await me(ctx, again)).user.id).toBe(m.user.id);
    expect(await ctx.s.prisma.user.count({ where: { email: 'alice@corp.test' } })).toBe(1);
    const audit = (await call(ctx, admin, 'GET', `/api/v1/organizations/${admin.orgId}/audit-logs`)).json().data;
    expect(audit.filter((a: { action: string }) => a.action === 'user.sso_created')).toHaveLength(1);

    // SSO-only accounts have no password: password sign-in fails like a wrong password, and there is none to change.
    expect((await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'alice@corp.test', password: PASSWORD } })).statusCode).toBe(401);
  });

  it('links an existing account by verified e-mail; password sign-in is off except for super administrators', async () => {
    await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/members`, { email: 'bob@corp.test', name: 'Bob', password: PASSWORD, role: 'VIEWER' });
    const bobPassword = await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'bob@corp.test', password: PASSWORD } });
    expect(bobPassword.statusCode).toBe(403);
    expect(bobPassword.json().error.message).toContain('single sign-on');
    expect((await login(ctx, 'admin@example.com')).userId).toBe(admin.userId);

    const r = await sso(ctx, 'bob');
    const m = await me(ctx, r);
    expect(m.organizations).toEqual([expect.objectContaining({ role: 'VIEWER' })]); // existing membership kept
    // Account-level event (no organization): recorded in the platform audit log.
    expect(await ctx.s.prisma.auditLog.count({ where: { action: 'user.sso_linked', targetId: m.user.id } })).toBe(1);
  });

  it('refuses unverified e-mail matches, other domains, and disabled users', async () => {
    await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/members`, { email: 'carol@corp.test', name: 'Carol', password: PASSWORD, role: 'VIEWER' });
    expect((await sso(ctx, 'carol')).headers.location).toBe('/login?error=sso_email_unverified');
    expect((await sso(ctx, 'eve')).headers.location).toBe('/login?error=sso_domain');
    expect(await ctx.s.prisma.user.count({ where: { email: 'eve@evil.test' } })).toBe(0);

    await sso(ctx, 'dan');
    await ctx.s.prisma.user.update({ where: { email: 'dan@corp.test' }, data: { disabledAt: new Date() } });
    const r = await sso(ctx, 'dan');
    expect(r.headers.location).toBe('/login?error=sso_disabled');
    expect(r.cookies.find((c) => c.name === 'moooni_session')).toBeUndefined();
  });

  it('binds the callback to the browser that started it, uses it once, and never redirects off-site', async () => {
    const ok = await sso(ctx, 'alice', '//evil.example/steal');
    expect(ok.headers.location).toBe('/');
    // Replay of a used callback, and a callback without the browser's state cookie.
    const replay = await ctx.app.inject({ method: 'GET', url: ok.callbackPath, cookies: { moooni_oidc: ok.stateCookie } });
    expect(replay.headers.location).toBe('/login?error=sso_failed');

    const start = await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/oidc/start' });
    const cb = await idp.authorize(String(start.headers.location), 'alice');
    const noCookie = await ctx.app.inject({ method: 'GET', url: cb.pathname + cb.search });
    expect(noCookie.headers.location).toBe('/login?error=sso_failed');
    const forged = await ctx.app.inject({ method: 'GET', url: cb.pathname + cb.search.replace(/code=[^&]+/, 'code=forged'), cookies: { moooni_oidc: start.cookies.find((c) => c.name === 'moooni_oidc')!.value } });
    expect(forged.headers.location).toBe('/login?error=sso_failed');
  });
});

describe('OIDC SSO without automatic user creation', () => {
  let ctx: Ctx;
  let admin: Session;
  beforeAll(async () => (ctx = await createCtx(ssoEnv())));
  afterAll(() => ctx.close());
  beforeEach(async () => {
    await ctx.reset();
    admin = await setupAdmin(ctx);
  });

  it('only lets in people an administrator added (with or without a password)', async () => {
    expect((await sso(ctx, 'alice')).headers.location).toBe('/login?error=sso_no_account');
    const added = await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/members`, { email: 'alice@corp.test', name: 'Alice', role: 'OPERATOR' });
    expect(added.statusCode, added.body).toBe(201);
    const m = await me(ctx, await sso(ctx, 'alice'));
    expect(m.organizations).toEqual([expect.objectContaining({ role: 'OPERATOR' })]);
    expect((await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/providers' })).json().passwordLogin).toBe(true);
    // The account has no password: there is none to change.
    const session = (await sso(ctx, 'alice')).cookies.find((c) => c.name === 'moooni_session')!.value;
    const csrf = (await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/me', cookies: { moooni_session: session } })).json().csrfToken;
    const change = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      cookies: { moooni_session: session },
      headers: { 'x-csrf-token': csrf },
      payload: { currentPassword: 'whatever', newPassword: PASSWORD },
    });
    expect(change.statusCode).toBe(400);
    expect(change.json().error.message).toContain('single sign-on');
  });
});

describe('without OIDC configured', () => {
  let ctx: Ctx;
  beforeAll(async () => (ctx = await createCtx()));
  afterAll(() => ctx.close());

  it('offers passwords only, and members always need a password', async () => {
    await ctx.reset();
    const admin = await setupAdmin(ctx);
    expect((await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/providers' })).json()).toEqual({ passwordLogin: true, passwordReset: false, oidc: null });
    expect((await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/oidc/start' })).statusCode).toBe(404);
    const r = await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/members`, { email: 'x@corp.test', name: 'X', role: 'VIEWER' });
    expect(r.statusCode).toBe(400);
  });
});
