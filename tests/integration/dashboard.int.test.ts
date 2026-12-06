import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PASSWORD, call, createCtx, createProject, login, setupAdmin, type Ctx, type Session } from './helpers.ts';

/** Configurable overview cards (ADR 0038). */
let ctx: Ctx;
let admin: Session;
let dev: Session; // DEVELOPER limited to Shop A
let shopA: string;
let shopB: string;

beforeAll(async () => (ctx = await createCtx()));
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  admin = await setupAdmin(ctx);
  shopA = await createProject(ctx, admin, admin.orgId, 'Shop A');
  shopB = await createProject(ctx, admin, admin.orgId, 'Shop B');
  await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/members`, { email: 'dev@acme.test', name: 'Dev', password: PASSWORD, role: 'DEVELOPER' });
  dev = await login(ctx, 'dev@acme.test');
  const r = await call(ctx, admin, 'PATCH', `/api/v1/organizations/${admin.orgId}/members/${dev.userId}`, { projectIds: [shopA] });
  expect(r.statusCode, r.body).toBe(200);
});

const url = (s: Session = admin) => `/api/v1/organizations/${s.orgId}/dashboard`;
const put = (cards: object[], s: Session = admin) => call(ctx, s, 'PUT', url(s), { cards });

describe('overview dashboard layout', () => {
  it('starts with the default, saves, reloads and resets', async () => {
    const first = await call(ctx, admin, 'GET', url());
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().data).toMatchObject({ custom: false, updatedAt: null });
    expect(first.json().data.cards.map((c: { type: string }) => c.type)).toContain('org-summary');

    const cards = [
      { id: 'a', type: 'issues', size: 'md', projectId: shopB, period: '7d', title: 'Shop B issues' },
      { id: 'b', type: 'uptime', size: 'sm' },
    ];
    const saved = await put(cards);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().data).toMatchObject({ custom: true, cards });
    expect((await call(ctx, admin, 'GET', url())).json().data).toMatchObject({ custom: true, cards });

    // Replaces, does not append.
    expect((await put([{ id: 'c', type: 'servers', size: 'lg' }])).json().data.cards).toHaveLength(1);
    expect(await ctx.s.prisma.dashboardLayout.count()).toBe(1);

    const reset = await call(ctx, admin, 'DELETE', url());
    expect(reset.json().data.custom).toBe(false);
    expect((await call(ctx, admin, 'GET', url())).json().data.custom).toBe(false);
  });

  it('keeps layouts per user', async () => {
    await put([{ id: 'a', type: 'projects', size: 'lg' }]);
    expect((await call(ctx, dev, 'GET', url(dev))).json().data.custom).toBe(false);
    expect((await put([{ id: 'x', type: 'visitors', size: 'md', projectId: shopA }], dev)).statusCode).toBe(200);
    expect((await call(ctx, admin, 'GET', url())).json().data.cards).toEqual([{ id: 'a', type: 'projects', size: 'lg' }]);
  });

  it('drops the project from organization cards and unknown properties', async () => {
    const r = await put([{ id: 'a', type: 'log-severity', size: 'sm', projectId: shopA, query: 'select 1' }]);
    expect(r.json().data.cards).toEqual([{ id: 'a', type: 'log-severity', size: 'sm' }]);
    expect((await call(ctx, admin, 'GET', url())).json().data.cards).toEqual([{ id: 'a', type: 'log-severity', size: 'sm' }]);
  });

  it('rejects invalid layouts', async () => {
    const bad = [
      [{ id: 'a', type: 'nope', size: 'sm' }],
      [{ id: 'a', type: 'issues', size: 'xl' }],
      [{ id: 'a', type: 'issues', size: 'sm', period: '1y' }],
      [{ id: 'a b', type: 'issues', size: 'sm' }],
      [{ id: 'a', type: 'issues', size: 'sm' }, { id: 'a', type: 'uptime', size: 'sm' }],
      Array.from({ length: 25 }, (_, i) => ({ id: `c${i}`, type: 'uptime', size: 'sm' })),
    ];
    for (const cards of bad) expect((await put(cards)).statusCode, JSON.stringify(cards)).toBe(400);
    expect(await ctx.s.prisma.dashboardLayout.count()).toBe(0);
  });

  it('only accepts projects the member can see, without telling them apart from missing ones', async () => {
    const hidden = await put([{ id: 'a', type: 'issues', size: 'sm', projectId: shopB }], dev);
    const missing = await put([{ id: 'a', type: 'issues', size: 'sm', projectId: randomUUID() }], dev);
    expect(hidden.statusCode).toBe(400);
    expect(missing.statusCode).toBe(400);
    expect(hidden.json().error.message.replace(shopB, 'X')).toBe(missing.json().error.message.replace(/[0-9a-f-]{36}/, 'X'));

    // Another organization's project.
    const other = await ctx.s.prisma.organization.create({ data: { name: 'Other', slug: 'other' } });
    const foreign = await ctx.s.prisma.project.create({ data: { organizationId: other.id, name: 'Theirs', slug: 'theirs' } });
    expect((await put([{ id: 'a', type: 'issues', size: 'sm', projectId: foreign.id }])).statusCode).toBe(400);
  });

  it('is private to members of the organization and needs a user session', async () => {
    const other = await ctx.s.prisma.organization.create({ data: { name: 'Other', slug: 'other' } });
    expect((await call(ctx, dev, 'GET', `/api/v1/organizations/${other.id}/dashboard`)).statusCode).toBe(404);
    expect((await call(ctx, dev, 'PUT', `/api/v1/organizations/${other.id}/dashboard`, { cards: [] })).statusCode).toBe(404);
    expect((await call(ctx, null, 'GET', url())).statusCode).toBe(401);
  });

  it('is deleted with the member’s account', async () => {
    await put([{ id: 'x', type: 'uptime', size: 'sm' }], dev);
    await ctx.s.prisma.user.delete({ where: { id: dev.userId } });
    expect(await ctx.s.prisma.dashboardLayout.count()).toBe(0);
  });
});
