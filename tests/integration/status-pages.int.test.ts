import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PASSWORD, call, createCtx, createProject, login, setupAdmin, type Ctx, type Session } from './helpers.ts';

let ctx: Ctx;
let s: Session;
let project: string;
const H = 3_600_000;
const DAY = 24 * H;

beforeAll(async () => {
  // Each test sends the public requests from its own address (x-forwarded-for), so their rate limit is separate.
  ctx = await createCtx({ UPTIME_ALLOW_CIDRS: '127.0.0.1/32', TRUST_PROXY: 'true' });
});
afterAll(async () => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  s = await setupAdmin(ctx);
  project = await createProject(ctx, s);
});

const monitor = async (name: string, p = project, who: Session = s) => {
  const r = await call(ctx, who, 'POST', `/api/v1/projects/${p}/monitors`, { name, check: { kind: 'http', url: `http://127.0.0.1:9/${name.toLowerCase()}` } });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().data.id as string;
};
/** Confirmed status history: [ms ago, status][] oldest first; the last one becomes the monitor's current status. */
const history = async (id: string, changes: [number, string][]) => {
  const scope = { organizationId: s.orgId, projectId: project };
  for (const [ago, st] of changes) await ctx.s.uptime.recordStatus(scope, id, new Date(Date.now() - ago), st, st === 'down' ? 'connect ECONNREFUSED 10.1.2.3:5432' : null);
  const [ago, st] = changes.at(-1)!;
  await ctx.s.prisma.uptimeMonitor.update({ where: { id }, data: { status: st, statusSince: new Date(Date.now() - ago), lastError: st === 'down' ? 'connect ECONNREFUSED 10.1.2.3:5432' : null } });
};
const put = (body: Record<string, unknown>, p = project, who: Session = s) => call(ctx, who, 'PUT', `/api/v1/projects/${p}/status-page`, { title: 'Acme status', published: true, components: [], ...body });
const pub = (slug: string) => ctx.app.inject({ method: 'GET', url: `/api/v1/public/status/${slug}`, headers: { 'x-forwarded-for': '203.0.113.9' } });
const member = async (email: string, role: string) => {
  await call(ctx, s, 'POST', `/api/v1/organizations/${s.orgId}/members`, { email, name: role, role, password: PASSWORD });
  return login(ctx, email);
};

describe('status pages', () => {
  it('shows only the listed checks, under their public names, with nothing internal', async () => {
    const api = await monitor('API prod (db-7)');
    const web = await monitor('Website');
    const hidden = await monitor('Internal admin');
    await history(api, [[3 * DAY, 'up']]);
    await history(web, [[3 * DAY, 'up']]);
    await history(hidden, [[3 * DAY, 'up'], [H, 'down']]);

    const saved = await put({ slug: 'acme', published: false, components: [{ monitorId: api, name: 'API' }, { monitorId: web }] });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().data).toMatchObject({ slug: 'acme', path: '/status/acme', components: [{ monitorId: api, name: 'API' }, { monitorId: web, name: 'Website' }] });
    // Not published yet: the same answer as an address nobody uses.
    const draft = await pub('acme');
    expect(draft.statusCode).toBe(404);
    const none = await pub('nobody-here');
    expect({ ...draft.json().error, requestId: null }).toEqual({ ...none.json().error, requestId: null });

    await put({ slug: 'acme', components: [{ monitorId: api, name: 'API' }, { monitorId: web }] });
    const res = await pub('acme');
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ title: 'Acme status', status: 'operational', days: 90, poweredBy: 'Moooni' });
    expect(body.components.map((c: { name: string; status: string }) => [c.name, c.status])).toEqual([['API', 'operational'], ['Website', 'operational']]);
    expect(body.components[0].history).toHaveLength(90);
    expect(body.components[0].uptimePct).toBe(100);
    // Days before the first status change have no data.
    expect(body.components[0].history[0].uptimePct).toBeNull();
    expect(res.headers['cache-control']).toBe('no-cache');
    for (const secret of [api, web, hidden, 'Internal admin', 'db-7', '127.0.0.1', 'ECONNREFUSED', project, s.orgId]) expect(res.body).not.toContain(secret);
  });

  it('turns status history into daily bars, uptime and the overall status', async () => {
    const a = await monitor('A');
    const b = await monitor('B');
    await history(a, [[3 * DAY, 'up'], [2 * DAY, 'down'], [2 * DAY - H, 'up']]);
    await history(b, [[3 * DAY, 'up']]);
    await put({ slug: 'history', components: [{ monitorId: a }, { monitorId: b }] });
    let body = (await pub('history')).json();
    const comp = body.components[0];
    expect(comp.history.reduce((n: number, d: { downtimeSec: number }) => n + d.downtimeSec, 0)).toBe(3600);
    expect(comp.history.reduce((n: number, d: { outages: number }) => n + d.outages, 0)).toBe(1);
    expect(comp.uptimePct).toBeCloseTo(((72 - 1) / 72) * 100, 2);
    expect(comp.history.at(-1).day).toBe(new Date().toISOString().slice(0, 10));
    expect(body.status).toBe('operational');

    // One of two checks down: partial outage. Saving the page again drops the 30 s cache.
    await history(b, [[10 * 60_000, 'down']]);
    await put({ slug: 'history', components: [{ monitorId: a }, { monitorId: b }] });
    body = (await pub('history')).json();
    expect(body.components.map((c: { status: string }) => c.status)).toEqual(['operational', 'major_outage']);
    expect(body.status).toBe('partial_outage');
  });

  it('validates the settings and keeps addresses unique across organizations', async () => {
    const id = await monitor('Site');
    expect((await put({ slug: 'ab', components: [] })).statusCode).toBe(400);
    expect((await put({ slug: 'Acme', components: [] })).statusCode).toBe(400);
    expect((await put({ slug: 'admin', components: [] })).json().error.message).toMatch(/reserved/);
    expect((await put({ slug: 'acme', components: [{ monitorId: id }, { monitorId: id }] })).statusCode).toBe(400);
    expect((await put({ slug: 'acme', components: [{ monitorId: '0190a000-0000-7000-8000-000000000000' }] })).statusCode).toBe(400);
    const other = await createProject(ctx, s, s.orgId, 'Other');
    const foreign = await monitor('Foreign', other);
    expect((await put({ slug: 'acme', components: [{ monitorId: foreign }] })).json().error.message).toMatch(/this project/);
    expect((await put({ slug: 'acme', components: [{ monitorId: id }] })).statusCode).toBe(200);

    // Another organization cannot take the address.
    const second = await call(ctx, s, 'POST', '/api/v1/organizations', { name: 'Beta' });
    expect(second.statusCode, second.body).toBe(201);
    const betaProject = await createProject(ctx, s, second.json().data.id, 'Shop');
    expect((await put({ slug: 'acme' }, betaProject)).statusCode).toBe(409);
    expect((await put({ slug: 'beta-shop' }, betaProject)).statusCode).toBe(200);
    // One page per project: saving again updates it, and the old address is free.
    expect((await put({ slug: 'acme-new', components: [{ monitorId: id }] })).json().data.slug).toBe('acme-new');
    expect((await pub('acme')).statusCode).toBe(404);
    expect((await put({ slug: 'acme' }, betaProject)).statusCode).toBe(200);
  });

  it('lets viewers read the settings, developers post notices and only administrators configure', async () => {
    const id = await monitor('Site');
    await put({ slug: 'roles', components: [{ monitorId: id }] });
    const viewer = await member('viewer@example.com', 'VIEWER');
    const dev = await member('dev@example.com', 'DEVELOPER');
    expect((await call(ctx, viewer, 'GET', `/api/v1/projects/${project}/status-page`)).json().data.slug).toBe('roles');
    expect((await put({ slug: 'roles' }, project, viewer)).statusCode).toBe(403);
    expect((await put({ slug: 'roles' }, project, dev)).statusCode).toBe(403);
    const notice = { title: 'Slow', impact: 'minor', status: 'investigating', message: 'Looking into it' };
    expect((await call(ctx, viewer, 'POST', `/api/v1/projects/${project}/status-page/notices`, notice)).statusCode).toBe(403);
    expect((await call(ctx, dev, 'POST', `/api/v1/projects/${project}/status-page/notices`, notice)).statusCode).toBe(201);
    expect((await call(ctx, null, 'GET', `/api/v1/projects/${project}/status-page`)).statusCode).toBe(401);
    // A project without a page.
    const other = await createProject(ctx, s, s.orgId, 'Other');
    expect((await call(ctx, s, 'GET', `/api/v1/projects/${other}/status-page`)).json().data).toBeNull();
    expect((await call(ctx, s, 'POST', `/api/v1/projects/${other}/status-page/notices`, notice)).statusCode).toBe(404);
  });

  it('publishes notices with their updates and moves them to past incidents when resolved', async () => {
    const a = await monitor('Checkout');
    const b = await monitor('Search');
    for (const id of [a, b]) await history(id, [[DAY, 'up']]);
    await put({ slug: 'notices', components: [{ monitorId: a }, { monitorId: b }] });
    const base = `/api/v1/projects/${project}/status-page/notices`;
    expect((await call(ctx, s, 'POST', base, { title: 'x', impact: 'minor', status: 'investigating', message: 'm', monitorIds: ['0190a000-0000-7000-8000-000000000000'] })).statusCode).toBe(400);
    const created = await call(ctx, s, 'POST', base, { title: 'Payments failing', impact: 'major', status: 'investigating', message: 'Card payments fail for some users.', monitorIds: [a] });
    expect(created.statusCode, created.body).toBe(201);
    const noticeId = created.json().data.id;

    let body = (await pub('notices')).json();
    expect(body.status).toBe('partial_outage');
    expect(body.components.map((c: { status: string }) => c.status)).toEqual(['partial_outage', 'operational']);
    expect(body.activeNotices).toEqual([
      expect.objectContaining({ title: 'Payments failing', impact: 'major', status: 'investigating', components: ['Checkout'], resolvedAt: null, updates: [expect.objectContaining({ message: 'Card payments fail for some users.' })] }),
    ]);
    expect(JSON.stringify(body)).not.toContain(noticeId);

    const upd = await call(ctx, s, 'POST', `${base}/${noticeId}/updates`, { status: 'identified', message: 'A provider is down.', impact: 'minor' });
    expect(upd.statusCode, upd.body).toBe(201);
    expect(upd.json().data.updates.map((u: { status: string }) => u.status)).toEqual(['identified', 'investigating']);
    body = (await pub('notices')).json();
    expect(body.status).toBe('degraded');
    expect(body.activeNotices[0].updates[0].message).toBe('A provider is down.');

    await call(ctx, s, 'POST', `${base}/${noticeId}/updates`, { status: 'resolved', message: 'Fixed.' });
    body = (await pub('notices')).json();
    expect(body.status).toBe('operational');
    expect(body.activeNotices).toEqual([]);
    expect(body.recentNotices).toEqual([expect.objectContaining({ title: 'Payments failing', status: 'resolved', resolvedAt: expect.any(String) })]);

    // An announcement for the whole service does not change the status.
    await call(ctx, s, 'POST', base, { title: 'New region', impact: 'none', status: 'monitoring', message: 'Now in Frankfurt.' });
    body = (await pub('notices')).json();
    expect(body.status).toBe('operational');
    expect(body.activeNotices[0].components).toEqual([]);

    const list = (await call(ctx, s, 'GET', base)).json().data;
    expect(list.map((n: { title: string }) => n.title)).toEqual(['New region', 'Payments failing']);
    expect((await call(ctx, s, 'DELETE', `${base}/${list[0].id}`)).statusCode).toBe(204);
    expect((await pub('notices')).json().activeNotices).toEqual([]);
    // A notice id from another project's page is not found.
    const other = await createProject(ctx, s, s.orgId, 'Other');
    await put({ slug: 'other-notices' }, other);
    expect((await call(ctx, s, 'POST', `/api/v1/projects/${other}/status-page/notices/${noticeId}/updates`, { status: 'resolved', message: 'x' })).statusCode).toBe(404);
  });

  it('shows maintenance of the listed checks, active and upcoming', async () => {
    const a = await monitor('Checkout');
    const b = await monitor('Search');
    const hidden = await monitor('Batch jobs');
    for (const id of [a, b, hidden]) await history(id, [[DAY, 'up']]);
    const mw = (body: Record<string, unknown>) => call(ctx, s, 'POST', `/api/v1/projects/${project}/maintenance`, body);
    const now = Date.now();
    await mw({ name: 'Checkout database upgrade', startsAt: new Date(now - H).toISOString(), endsAt: new Date(now + H).toISOString(), monitorIds: [a] });
    await mw({ name: 'Network work', startsAt: new Date(now + 2 * DAY).toISOString(), endsAt: new Date(now + 2 * DAY + H).toISOString() });
    await mw({ name: 'Batch nightly', startsAt: new Date(now - H).toISOString(), endsAt: new Date(now + H).toISOString(), monitorIds: [hidden] });
    await mw({ name: 'Far future', startsAt: new Date(now + 30 * DAY).toISOString(), endsAt: new Date(now + 30 * DAY + H).toISOString() });
    await put({ slug: 'maint', components: [{ monitorId: a }, { monitorId: b }] });
    const body = (await pub('maint')).json();
    expect(body.components.map((c: { status: string }) => c.status)).toEqual(['maintenance', 'operational']);
    expect(body.status).toBe('maintenance');
    expect(body.maintenance).toEqual([
      expect.objectContaining({ name: 'Checkout database upgrade', active: true, components: ['Checkout'] }),
      expect.objectContaining({ name: 'Network work', active: false, components: [] }),
    ]);
    expect(body.maintenance[0].startsAt).toBe(new Date(now - H).toISOString());
  });

  it('stops answering at once when unpublished or deleted, and limits each address', async () => {
    const id = await monitor('Site');
    await put({ slug: 'gone', components: [{ monitorId: id }] });
    expect((await pub('gone')).statusCode).toBe(200);
    await put({ slug: 'gone', published: false, components: [{ monitorId: id }] });
    expect((await pub('gone')).statusCode).toBe(404);
    await put({ slug: 'gone', components: [{ monitorId: id }] });
    expect((await pub('gone')).statusCode).toBe(200);
    expect((await call(ctx, s, 'DELETE', `/api/v1/projects/${project}/status-page`)).statusCode).toBe(204);
    expect((await pub('gone')).statusCode).toBe(404);
    // Deleting the project deletes its page.
    await put({ slug: 'gone', components: [{ monitorId: id }] });
    expect((await call(ctx, s, 'DELETE', `/api/v1/projects/${project}`)).statusCode).toBe(204);
    expect(await ctx.s.prisma.statusPage.count()).toBe(0);

    const codes: number[] = [];
    for (let i = 0; i < 70; i++) codes.push((await ctx.app.inject({ method: 'GET', url: '/api/v1/public/status/nobody-here', headers: { 'x-forwarded-for': '198.51.100.7' } })).statusCode);
    expect(codes.filter((c) => c === 429).length).toBeGreaterThan(0);
  });
});
