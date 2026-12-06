import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PASSWORD, call, createCtx, login, setupAdmin, type Ctx, type Session } from './helpers.ts';

let ctx: Ctx;
let root: Session;

beforeAll(async () => {
  ctx = await createCtx();
});
afterAll(async () => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  root = await setupAdmin(ctx);
});

const member = async (email: string, name: string, role = 'VIEWER') => {
  const r = await call(ctx, root, 'POST', `/api/v1/organizations/${root.orgId}/members`, { email, name, role, password: PASSWORD });
  expect(r.statusCode, r.body).toBe(201);
  return login(ctx, email);
};
const setRole = (who: Session, userId: string, isSuperAdmin: boolean) => call(ctx, who, 'PATCH', `/api/v1/admin/users/${userId}`, { isSuperAdmin });

describe('super administrators', () => {
  it('lists accounts, makes a second super administrator, audits it, and the role takes effect at once', async () => {
    const owner = await member('olivia@example.com', 'Olivia', 'ORGANIZATION_OWNER');
    await member('bob@example.com', 'Bob');

    const list = await call(ctx, root, 'GET', '/api/v1/admin/users');
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().total).toBe(3);
    expect(list.json().data.map((u: { name: string }) => u.name)).toEqual(['Admin', 'Bob', 'Olivia']); // super administrators first
    expect(list.json().data[0]).toMatchObject({ isSuperAdmin: true, hasPassword: true, mfaEnabled: false, sso: false, disabled: false, organizations: 1 });
    expect(list.json().data[0]).not.toHaveProperty('passwordHash');
    const search = await call(ctx, root, 'GET', '/api/v1/admin/users?q=OLIV');
    expect(search.json().data.map((u: { email: string }) => u.email)).toEqual(['olivia@example.com']);

    // An organization owner is not a platform administrator.
    expect((await call(ctx, owner, 'GET', '/api/v1/admin/users')).statusCode).toBe(403);
    expect((await setRole(owner, owner.userId, true)).statusCode).toBe(403);
    expect((await call(ctx, owner, 'GET', '/api/v1/admin/system')).statusCode).toBe(403);

    const grant = await setRole(root, owner.userId, true);
    expect(grant.statusCode, grant.body).toBe(200);
    expect(grant.json().data).toMatchObject({ email: 'olivia@example.com', isSuperAdmin: true });
    // Her existing session has the role from the next request.
    expect((await call(ctx, owner, 'GET', '/api/v1/admin/system')).statusCode).toBe(200);
    expect((await call(ctx, owner, 'GET', '/api/v1/auth/me')).json().user.isSuperAdmin).toBe(true);
    // Repeating it changes nothing and logs nothing more.
    expect((await setRole(root, owner.userId, true)).statusCode).toBe(200);

    const logs = await ctx.s.prisma.auditLog.findMany({ where: { action: { startsWith: 'platform.super_admin' } } });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ organizationId: null, actorUserId: root.userId, targetId: owner.userId, action: 'platform.super_admin_granted' });

    // She can now remove the first one; the activity feed shows both changes, newest first.
    expect((await setRole(owner, root.userId, false)).statusCode).toBe(200);
    expect((await call(ctx, root, 'GET', '/api/v1/admin/system')).statusCode).toBe(403);
    const feed = await call(ctx, owner, 'GET', '/api/v1/admin/audit-logs');
    expect(feed.statusCode, feed.body).toBe(200);
    expect(feed.json().data.slice(0, 2).map((r: { action: string; actor: { name: string } }) => [r.action, r.actor.name])).toEqual([
      ['platform.super_admin_revoked', 'Olivia'],
      ['platform.super_admin_granted', 'Admin'],
    ]);
    const older = await call(ctx, owner, 'GET', `/api/v1/admin/audit-logs?before=${feed.json().data[0].id}&limit=1`);
    expect(older.json().data.map((r: { action: string }) => r.action)).toEqual(['platform.super_admin_granted']);
    // Organization audit entries stay out of the platform feed.
    expect(feed.json().data.every((r: { action: string }) => !r.action.startsWith('member.'))).toBe(true);
  });

  it('never leaves the installation without a super administrator', async () => {
    const last = await setRole(root, root.userId, false);
    expect(last.statusCode).toBe(409);
    expect(last.json().error.message).toMatch(/at least one super administrator/);

    // A disabled super administrator does not count, and a disabled account cannot be made one.
    const bob = await member('bob@example.com', 'Bob');
    expect((await setRole(root, bob.userId, true)).statusCode).toBe(200);
    await ctx.s.prisma.user.update({ where: { id: bob.userId }, data: { disabledAt: new Date() } });
    expect((await setRole(root, root.userId, false)).statusCode).toBe(409);
    expect((await setRole(root, bob.userId, false)).statusCode).toBe(200);
    expect((await setRole(root, bob.userId, true)).statusCode).toBe(400);

    // Two super administrators removing each other at the same moment: one of them stays.
    const carol = await member('carol@example.com', 'Carol');
    expect((await setRole(root, carol.userId, true)).statusCode).toBe(200);
    const both = await Promise.all([setRole(root, carol.userId, false), setRole(carol, root.userId, false)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(await ctx.s.prisma.user.count({ where: { isSuperAdmin: true, disabledAt: null } })).toBe(1);

    expect((await setRole(root, '00000000-0000-7000-8000-000000000000', true)).statusCode).toBe(404);
  });
});
