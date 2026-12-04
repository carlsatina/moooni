import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '@moooni/shared';
import { AlertEngine } from '@moooni/worker';
import { PASSWORD, call, createCtx, createKey, createProject, drain, ingest, login, setupAdmin, type Ctx, type Session } from './helpers.ts';

/** Members limited to some projects (ADR 0030). */
let ctx: Ctx;
let admin: Session;
let dev: Session; // DEVELOPER limited to project A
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
  const r = await limit(dev.userId, [shopA]);
  expect(r.statusCode, r.body).toBe(200);
  expect(r.json().data.projectIds).toEqual([shopA]);
});

const limit = (userId: string, projectIds: string[] | null, extra: object = {}) =>
  call(ctx, admin, 'PATCH', `/api/v1/organizations/${admin.orgId}/members/${userId}`, { projectIds, ...extra });
const get = (s: Session, url: string) => call(ctx, s, 'GET', url);
const incident = (projectId: string, title: string) =>
  ctx.s.prisma.incident.create({ data: { organizationId: admin.orgId, projectId, title, severity: 'critical', groupKey: randomBytes(8).toString('hex'), lastNotifiedAt: new Date() } });

describe('project-scoped access', () => {
  it('shows only the allowed projects and hides the others like missing ones', async () => {
    expect((await get(dev, `/api/v1/organizations/${admin.orgId}/projects`)).json().data.map((p: { name: string }) => p.name)).toEqual(['Shop A']);
    expect((await get(dev, `/api/v1/projects/${shopA}`)).statusCode).toBe(200);
    for (const url of [`/api/v1/projects/${shopB}`, `/api/v1/projects/${shopB}/logs`, `/api/v1/projects/${shopB}/issues`, `/api/v1/projects/${shopB}/retention`])
      expect((await get(dev, url)).statusCode, url).toBe(404);
    expect((await get(admin, `/api/v1/projects/${shopB}/logs`)).statusCode).toBe(200);
    const overview = (await get(dev, `/api/v1/organizations/${admin.orgId}/overview`)).json();
    expect(overview.projects).toBe(1);
  });

  it('filters keys, incidents, silences, usage and cross-project traces', async () => {
    const keyA = await createKey(ctx, admin, { type: 'SERVER_INGEST', projectId: shopA });
    const keyB = await createKey(ctx, admin, { type: 'SERVER_INGEST', projectId: shopB });
    await createKey(ctx, admin, { type: 'READ_ONLY' });
    const keys = (await get(dev, `/api/v1/organizations/${admin.orgId}/api-keys`)).json().data;
    expect(keys.map((k: { id: string }) => k.id)).toEqual([keyA.id]);
    expect((await get(dev, `/api/v1/organizations/${admin.orgId}/api-keys?projectId=${shopB}`)).statusCode).toBe(404);

    const [incA, incB] = [await incident(shopA, 'A down'), await incident(shopB, 'B down')];
    expect((await get(dev, `/api/v1/organizations/${admin.orgId}/incidents?status=all`)).json().data.map((i: { id: string }) => i.id)).toEqual([incA.id]);
    expect((await get(dev, `/api/v1/organizations/${admin.orgId}/incidents/${incB.id}`)).statusCode).toBe(404);

    const ends = new Date(Date.now() + 3_600_000).toISOString();
    expect((await call(ctx, dev, 'POST', `/api/v1/organizations/${admin.orgId}/silences`, { endsAt: ends })).statusCode).toBe(400);
    expect((await call(ctx, dev, 'POST', `/api/v1/organizations/${admin.orgId}/silences`, { endsAt: ends, projectId: shopB })).statusCode).toBe(400);
    expect((await call(ctx, dev, 'POST', `/api/v1/organizations/${admin.orgId}/silences`, { endsAt: ends, projectId: shopA })).statusCode).toBe(201);
    const silB = (await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/silences`, { endsAt: ends, projectId: shopB })).json().data;
    expect((await get(dev, `/api/v1/organizations/${admin.orgId}/silences`)).json().data).toHaveLength(1);
    expect((await call(ctx, dev, 'DELETE', `/api/v1/organizations/${admin.orgId}/silences/${silB.id}`)).statusCode).toBe(404);

    // One trace through both projects: the member sees the segment of project A only.
    const traceId = randomBytes(16).toString('hex');
    const tx = (spanId: string, parent: string | undefined, name: string) => ({
      event_type: 'TRANSACTION',
      trace_id: traceId,
      span_id: spanId,
      ...(parent ? { parent_span_id: parent } : {}),
      data: { name, op: 'http.server', start_timestamp: new Date(Date.now() - 1000).toISOString(), duration_ms: 50, status: 'ok' },
    });
    const a = randomBytes(8).toString('hex');
    expect((await ingest(ctx, keyA.token, [tx(a, undefined, 'GET /a')], { path: 'traces' })).statusCode).toBe(202);
    expect((await ingest(ctx, keyB.token, [tx(randomBytes(8).toString('hex'), a, 'GET /b')], { path: 'traces' })).statusCode).toBe(202);
    await drain(ctx);
    expect((await get(admin, `/api/v1/organizations/${admin.orgId}/traces/${traceId}`)).json().data.transactions).toHaveLength(2);
    const seen = (await get(dev, `/api/v1/organizations/${admin.orgId}/traces/${traceId}`)).json().data.transactions;
    expect(seen.map((t: { name: string }) => t.name)).toEqual(['GET /a']);

    // Span ids come from senders. A transaction in project A that reuses project B's transaction span id (visible as
    // the parent in trace headers) must not pull B's spans into A's view.
    const bTx = randomBytes(8).toString('hex');
    const withSpans = (spanId: string, name: string, description: string) => ({
      ...tx(spanId, undefined, name),
      data: { ...tx(spanId, undefined, name).data, spans: [{ span_id: randomBytes(8).toString('hex'), parent_span_id: spanId, op: 'db.query', description, start_offset_ms: 1, duration_ms: 5 }] },
    });
    expect((await ingest(ctx, keyB.token, [withSpans(bTx, 'GET /b-secret', 'SELECT card FROM b_payments')], { path: 'traces' })).statusCode).toBe(202);
    expect((await ingest(ctx, keyA.token, [withSpans(bTx, 'GET /a-copy', 'SELECT 1')], { path: 'traces' })).statusCode).toBe(202);
    await drain(ctx);
    const view = (await get(dev, `/api/v1/organizations/${admin.orgId}/traces/${traceId}`)).body;
    expect(view).toContain('SELECT 1');
    expect(view).not.toContain('b_payments');
    expect((await get(admin, `/api/v1/organizations/${admin.orgId}/traces/${traceId}`)).body).toContain('b_payments');
  });

  it('notifies in the app only about incidents in the member\'s projects', async () => {
    const engine = new AlertEngine(ctx.s.prisma, createLogger('test', 'silent'), { publicUrl: 'https://moooni.example.com' });
    await engine.notifyResolved(await incident(shopB, 'B down'));
    await engine.notifyResolved(await incident(shopA, 'A down'));
    const mine = (await get(dev, '/api/v1/me/notifications')).json().data.map((n: { title: string }) => n.title);
    expect(mine).toEqual([expect.stringContaining('A down')]);
    expect((await get(admin, '/api/v1/me/notifications')).json().data).toHaveLength(2);
  });

  it('cannot limit owners or admins; promotion lifts the limit; changes are audited', async () => {
    expect((await limit(admin.userId, [shopA])).statusCode).toBe(400);
    expect((await limit(dev.userId, [shopA, '00000000-0000-4000-8000-000000000000'])).statusCode).toBe(400);
    const members = (await get(admin, `/api/v1/organizations/${admin.orgId}/members`)).json().data;
    expect(members.find((m: { userId: string }) => m.userId === dev.userId).projectIds).toEqual([shopA]);

    const promoted = await call(ctx, admin, 'PATCH', `/api/v1/organizations/${admin.orgId}/members/${dev.userId}`, { role: 'ADMIN' });
    expect(promoted.json().data).toMatchObject({ role: 'ADMIN', projectIds: null });
    await call(ctx, admin, 'PATCH', `/api/v1/organizations/${admin.orgId}/members/${dev.userId}`, { role: 'VIEWER' });
    expect((await get(dev, `/api/v1/projects/${shopB}`)).statusCode).toBe(200); // the limit does not come back

    const actions = (await get(admin, `/api/v1/organizations/${admin.orgId}/audit-logs`)).json().data.map((a: { action: string }) => a.action);
    expect(actions.filter((a: string) => a === 'member.projects_changed')).toHaveLength(2);
  });

  it('a deleted project leaves the member with the remaining ones (or none)', async () => {
    expect((await call(ctx, admin, 'DELETE', `/api/v1/projects/${shopA}`)).statusCode).toBe(204);
    expect((await get(dev, `/api/v1/organizations/${admin.orgId}/projects`)).json().data).toEqual([]);
    expect((await get(dev, `/api/v1/projects/${shopB}`)).statusCode).toBe(404);
    expect((await limit(dev.userId, null)).json().data.projectIds).toBeNull();
    expect((await get(dev, `/api/v1/projects/${shopB}`)).statusCode).toBe(200);
  });
});
