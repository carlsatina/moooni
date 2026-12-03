import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PASSWORD, call, createCtx, login, setupAdmin, type Ctx } from './helpers.ts';

let ctx: Ctx;
beforeAll(async () => (ctx = await createCtx()));
afterAll(() => ctx.close());
beforeEach(() => ctx.reset());

describe('authentication', () => {
  it('allows setup exactly once', async () => {
    expect((await ctx.app.inject('/api/v1/auth/setup-status')).json()).toEqual({ needsSetup: true });
    const s = await setupAdmin(ctx);
    expect(s.orgId).toBeTruthy();
    const again = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: { name: 'X', email: 'x@example.com', password: PASSWORD, organizationName: 'X' },
    });
    expect(again.statusCode).toBe(409);
    expect((await ctx.app.inject('/api/v1/auth/setup-status')).json()).toEqual({ needsSetup: false });
  });

  it('rejects weak passwords at setup', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: { name: 'X', email: 'x@example.com', password: 'short', organizationName: 'X' },
    });
    expect(r.statusCode).toBe(400);
  });

  it('logs in, exposes me, logs out', async () => {
    await setupAdmin(ctx);
    const bad = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'admin@example.com', password: 'wrong password!!' },
    });
    expect(bad.statusCode).toBe(401);
    const unknown = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: 'nobody@example.com', password: 'wrong password!!' },
    });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json().error.message).toBe(bad.json().error.message);

    const s = await login(ctx, 'ADMIN@example.com');
    const me = await call(ctx, s, 'GET', '/api/v1/auth/me');
    expect(me.statusCode).toBe(200);
    expect(me.json().user.isSuperAdmin).toBe(true);

    expect((await call(ctx, s, 'POST', '/api/v1/auth/logout')).statusCode).toBe(204);
    expect((await call(ctx, s, 'GET', '/api/v1/auth/me')).statusCode).toBe(401);
  });

  it('requires a CSRF token for cookie-authenticated mutations', async () => {
    const s = await setupAdmin(ctx);
    const r = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/organizations/${s.orgId}/projects`,
      headers: { cookie: s.cookie },
      payload: { name: 'x' },
    });
    expect(r.statusCode).toBe(403);
    const ok = await call(ctx, s, 'POST', `/api/v1/organizations/${s.orgId}/projects`, { name: 'x' });
    expect(ok.statusCode).toBe(201);
  });

  it('rate limits repeated failed logins', async () => {
    await setupAdmin(ctx);
    let last = 0;
    for (let i = 0; i < 12; i++) {
      last = (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: 'rl@example.com', password: 'wrong password!!' },
        })
      ).statusCode;
    }
    expect(last).toBe(429);
  });

  it('changes password and revokes other sessions', async () => {
    const s1 = await setupAdmin(ctx);
    const s2 = await login(ctx, 'admin@example.com');
    const r = await call(ctx, s1, 'POST', '/api/v1/auth/change-password', {
      currentPassword: PASSWORD,
      newPassword: 'another long passphrase',
    });
    expect(r.statusCode).toBe(204);
    expect((await call(ctx, s2, 'GET', '/api/v1/auth/me')).statusCode).toBe(401);
    expect((await call(ctx, s1, 'GET', '/api/v1/auth/me')).statusCode).toBe(200);
    await login(ctx, 'admin@example.com', 'another long passphrase');
  });

  it('records an audit trail', async () => {
    const s = await setupAdmin(ctx);
    await call(ctx, s, 'POST', `/api/v1/organizations/${s.orgId}/projects`, { name: 'Audited' });
    const r = await call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/audit-logs`);
    expect(r.json().data[0]).toMatchObject({
      action: 'project.created',
      actor: { kind: 'user', label: 'admin@example.com' },
    });
  });
});
