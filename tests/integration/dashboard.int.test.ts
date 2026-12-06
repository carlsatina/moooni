import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PASSWORD, call, createCtx, createProject, login, setupAdmin, type Ctx, type Session } from './helpers.ts';

/** Overview dashboards: card validation (ADR 0038), personal dashboards and the organization default (ADR 0039). */
let ctx: Ctx;
let admin: Session;
let dev: Session; // DEVELOPER limited to Shop A
let shopA: string;
let shopB: string;
/** A fresh address per test: the login limit (10 per address and account) lives in the process. */
let n = 0;

beforeAll(async () => (ctx = await createCtx()));
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  admin = await setupAdmin(ctx);
  shopA = await createProject(ctx, admin, admin.orgId, 'Shop A');
  shopB = await createProject(ctx, admin, admin.orgId, 'Shop B');
  const email = `dev${++n}@acme.test`;
  await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/members`, { email, name: 'Dev', password: PASSWORD, role: 'DEVELOPER' });
  dev = await login(ctx, email);
  const r = await call(ctx, admin, 'PATCH', `/api/v1/organizations/${admin.orgId}/members/${dev.userId}`, { projectIds: [shopA] });
  expect(r.statusCode, r.body).toBe(200);
});

const list = (s: Session = admin) => call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/dashboards`);
const create = (body: object, s: Session = admin) => call(ctx, s, 'POST', `/api/v1/organizations/${s.orgId}/dashboards`, body);
const patch = (id: string, body: object, s: Session = admin) => call(ctx, s, 'PATCH', `/api/v1/dashboards/${id}`, body);
const putDefault = (cards: object[], s: Session = admin) => call(ctx, s, 'PUT', `/api/v1/organizations/${s.orgId}/default-dashboard`, { cards });

describe('personal dashboards', () => {
  it('lists none at first with the built-in default, then creates, renames, edits and deletes', async () => {
    const first = await list();
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().data).toEqual([]);
    expect(first.json().default).toMatchObject({ source: 'builtin', updatedAt: null, canEdit: true });
    const builtin = first.json().default.cards;
    expect(builtin.map((c: { type: string }) => c.type)).toContain('org-summary');

    // Without cards: a copy of the default.
    const a = await create({ name: '  On call ' });
    expect(a.statusCode, a.body).toBe(201);
    expect(a.json().data).toMatchObject({ name: 'On call', cards: builtin });
    const cards = [
      { id: 'a', type: 'issues', size: 'md', projectId: shopB, period: '7d', title: 'Shop B issues' },
      { id: 'b', type: 'uptime', size: 'sm' },
    ];
    const b = await create({ name: 'Marketing', cards });
    expect(b.json().data.cards).toEqual(cards);
    expect((await list()).json().data.map((d: { name: string }) => d.name)).toEqual(['On call', 'Marketing']);

    const id = a.json().data.id;
    const renamed = await patch(id, { name: 'Night shift' });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json().data).toMatchObject({ name: 'Night shift', cards: builtin });
    const edited = await patch(id, { cards: [{ id: 'x', type: 'servers', size: 'lg' }] });
    expect(edited.json().data).toMatchObject({ name: 'Night shift', cards: [{ id: 'x', type: 'servers', size: 'lg' }] });

    expect((await call(ctx, admin, 'DELETE', `/api/v1/dashboards/${id}`)).statusCode).toBe(204);
    expect((await list()).json().data.map((d: { name: string }) => d.name)).toEqual(['Marketing']);
    expect((await call(ctx, admin, 'DELETE', `/api/v1/dashboards/${id}`)).statusCode).toBe(404);
  });

  it('keeps names unique per member, case-insensitively, and allows at most 10', async () => {
    await create({ name: 'Ops' });
    expect((await create({ name: 'ops' })).statusCode).toBe(409);
    const other = await create({ name: 'Other' });
    expect((await patch(other.json().data.id, { name: 'OPS' })).statusCode).toBe(409);
    expect((await patch(other.json().data.id, { name: 'Other' })).statusCode).toBe(200); // its own name is fine
    expect((await create({ name: 'Ops' }, dev)).statusCode).toBe(201); // another member
    for (let i = 0; i < 8; i++) expect((await create({ name: `D${i}` })).statusCode).toBe(201);
    expect((await create({ name: 'Eleventh' })).statusCode).toBe(409);
  });

  it('does not let two concurrent creates pass the limit', async () => {
    for (let i = 0; i < 9; i++) await create({ name: `D${i}` });
    const codes = (await Promise.all([create({ name: 'X' }), create({ name: 'Y' }), create({ name: 'Z' })])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([201, 409, 409]);
  });

  it('belongs to its author only', async () => {
    const mine = (await create({ name: 'Mine' }, dev)).json().data.id;
    expect((await list()).json().data).toEqual([]);
    expect((await patch(mine, { name: 'Taken' })).statusCode).toBe(404);
    expect((await call(ctx, admin, 'DELETE', `/api/v1/dashboards/${mine}`)).statusCode).toBe(404);
    expect((await patch(randomUUID(), { name: 'x' })).statusCode).toBe(404);
  });

  it('is removed with the account', async () => {
    await create({ name: 'Mine' }, dev);
    await ctx.s.prisma.user.delete({ where: { id: dev.userId } });
    expect(await ctx.s.prisma.dashboard.count()).toBe(0);
  });
});

describe('card validation', () => {
  it('drops the project from organization cards and unknown properties', async () => {
    const r = await create({ name: 'D', cards: [{ id: 'a', type: 'log-severity', size: 'sm', projectId: shopA, query: 'select 1' }] });
    expect(r.json().data.cards).toEqual([{ id: 'a', type: 'log-severity', size: 'sm' }]);
  });

  it('rejects invalid card lists', async () => {
    const bad = [
      [{ id: 'a', type: 'nope', size: 'sm' }],
      [{ id: 'a', type: 'issues', size: 'xl' }],
      [{ id: 'a', type: 'issues', size: 'sm', period: '1y' }],
      [{ id: 'a b', type: 'issues', size: 'sm' }],
      [{ id: 'a', type: 'issues', size: 'sm' }, { id: 'a', type: 'uptime', size: 'sm' }],
      Array.from({ length: 25 }, (_, i) => ({ id: `c${i}`, type: 'uptime', size: 'sm' })),
    ];
    for (const cards of bad) {
      expect((await create({ name: 'D', cards })).statusCode, JSON.stringify(cards)).toBe(400);
      expect((await putDefault(cards)).statusCode, JSON.stringify(cards)).toBe(400);
    }
    for (const name of ['', '   ', 'x'.repeat(61)]) expect((await create({ name })).statusCode, name).toBe(400);
    expect(await ctx.s.prisma.dashboard.count()).toBe(0);
  });

  it('only accepts projects the member can see, without telling them apart from missing ones', async () => {
    const hidden = await create({ name: 'D', cards: [{ id: 'a', type: 'issues', size: 'sm', projectId: shopB }] }, dev);
    const missing = await create({ name: 'D', cards: [{ id: 'a', type: 'issues', size: 'sm', projectId: randomUUID() }] }, dev);
    expect(hidden.statusCode).toBe(400);
    expect(missing.statusCode).toBe(400);
    expect(hidden.json().error.message.replace(shopB, 'X')).toBe(missing.json().error.message.replace(/[0-9a-f-]{36}/, 'X'));
    const d = (await create({ name: 'D' }, dev)).json().data.id;
    expect((await patch(d, { cards: [{ id: 'a', type: 'issues', size: 'sm', projectId: shopB }] }, dev)).statusCode).toBe(400);

    const other = await ctx.s.prisma.organization.create({ data: { name: 'Other', slug: 'other' } });
    const foreign = await ctx.s.prisma.project.create({ data: { organizationId: other.id, name: 'Theirs', slug: 'theirs' } });
    expect((await create({ name: 'D', cards: [{ id: 'a', type: 'issues', size: 'sm', projectId: foreign.id }] })).statusCode).toBe(400);
    expect((await putDefault([{ id: 'a', type: 'issues', size: 'sm', projectId: foreign.id }])).statusCode).toBe(400);
  });

  it('is private to members of the organization and needs a user session', async () => {
    const other = await ctx.s.prisma.organization.create({ data: { name: 'Other', slug: 'other' } });
    expect((await call(ctx, dev, 'GET', `/api/v1/organizations/${other.id}/dashboards`)).statusCode).toBe(404);
    expect((await call(ctx, dev, 'POST', `/api/v1/organizations/${other.id}/dashboards`, { name: 'x' })).statusCode).toBe(404);
    expect((await call(ctx, dev, 'GET', `/api/v1/organizations/${other.id}/default-dashboard`)).statusCode).toBe(404);
    expect((await call(ctx, null, 'GET', `/api/v1/organizations/${admin.orgId}/dashboards`)).statusCode).toBe(401);
  });
});

describe('organization default', () => {
  it('is set by administrators, seen by everyone, used for new dashboards, audit-logged and resettable', async () => {
    const cards = [{ id: 'b', type: 'issues', size: 'lg', projectId: shopB }]; // any project of the organization
    const r = await putDefault(cards);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().data).toMatchObject({ source: 'organization', cards, canEdit: true });

    const seen = (await list(dev)).json().default;
    expect(seen).toMatchObject({ source: 'organization', cards, canEdit: false });
    expect((await call(ctx, dev, 'GET', `/api/v1/organizations/${admin.orgId}/default-dashboard`)).json().data.cards).toEqual(cards);
    // A new personal dashboard copies it (here as admin, who can see Shop B).
    expect((await create({ name: 'Copy' })).json().data.cards).toEqual(cards);

    const reset = await call(ctx, admin, 'DELETE', `/api/v1/organizations/${admin.orgId}/default-dashboard`);
    expect(reset.json().data.source).toBe('builtin');
    const actions = (await call(ctx, admin, 'GET', `/api/v1/organizations/${admin.orgId}/audit-logs`)).json().data.map((a: { action: string }) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['dashboard.default_updated', 'dashboard.default_reset']));
  });

  it('cannot be changed without org:update', async () => {
    expect((await putDefault([{ id: 'a', type: 'uptime', size: 'sm' }], dev)).statusCode).toBe(403);
    expect((await call(ctx, dev, 'DELETE', `/api/v1/organizations/${admin.orgId}/default-dashboard`)).statusCode).toBe(403);
    expect(await ctx.s.prisma.organizationDashboard.count()).toBe(0);
  });

  it('keeps the default when the administrator who set it is deleted', async () => {
    await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/members`, { email: 'ops@acme.test', name: 'Ops', password: PASSWORD, role: 'ADMIN' });
    const ops = await login(ctx, 'ops@acme.test');
    await putDefault([{ id: 'a', type: 'uptime', size: 'sm' }], ops);
    await ctx.s.prisma.user.delete({ where: { id: ops.userId } });
    expect((await list()).json().default).toMatchObject({ source: 'organization', cards: [{ id: 'a', type: 'uptime', size: 'sm' }] });
  });
});
