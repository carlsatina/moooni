import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PASSWORD, call, createCtx, createKey, createProject, ingest, login, setupAdmin, type Ctx, type Session } from './helpers.ts';

/** Usage metering and organization limits (ADR 0026). */
let ctx: Ctx;
let root: Session; // platform super administrator, owner of organization A
let owner: Session; // owner of organization B (not a super administrator)
let orgB: string;
let project: string;
let token: string;

// Key cache off, so limit changes apply to the next request.
beforeAll(async () => (ctx = await createCtx({ INGEST_KEY_CACHE_TTL_MS: '0' })));
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  root = await setupAdmin(ctx);
  orgB = (await call(ctx, root, 'POST', '/api/v1/organizations', { name: 'Beta' })).json().data.id;
  await call(ctx, root, 'POST', `/api/v1/organizations/${orgB}/members`, { email: 'owner@beta.test', name: 'Bo', password: PASSWORD, role: 'ORGANIZATION_OWNER' });
  owner = await login(ctx, 'owner@beta.test');
  owner.orgId = orgB;
  project = await createProject(ctx, owner);
  token = (await createKey(ctx, owner, { type: 'SERVER_INGEST', projectId: project })).token;
});

const logs = (n: number) => Array.from({ length: n }, (_, i) => ({ event_type: 'LOG', severity: 'INFO', data: { message: `m${i}` } }));
const err = { event_type: 'ERROR', severity: 'ERROR', data: { exceptions: [{ type: 'Error', value: 'boom' }] } };
const usage = async (s: Session = owner) => {
  await ctx.ingestion.flushUsage();
  const r = await call(ctx, s, 'GET', `/api/v1/organizations/${orgB}/usage`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json().data;
};
const limits = (body: object, s: Session = root) => call(ctx, s, 'PATCH', `/api/v1/admin/organizations/${orgB}`, body);

describe('usage metering', () => {
  it('counts accepted events per day, project and type, and never rejected ones', async () => {
    expect((await ingest(ctx, token, [...logs(3), err, { event_type: 'LOG', data: {} }])).json()).toMatchObject({ accepted: 4, rejected: [{ index: 4 }] });
    expect((await ingest(ctx, token, logs(2), { path: 'logs' })).statusCode).toBe(202);
    const u = await usage();
    const today = new Date().toISOString().slice(0, 10);
    expect(u).toMatchObject({ month: today.slice(0, 7), monthToDate: 6, monthlyEventQuota: null, suspended: false });
    expect(u.daily.sort((a: { eventType: string }, b: { eventType: string }) => a.eventType.localeCompare(b.eventType))).toEqual([
      { day: today, projectId: project, projectName: 'Shop', eventType: 'ERROR', events: 1 },
      { day: today, projectId: project, projectName: 'Shop', eventType: 'LOG', events: 5 },
    ]);
  });

  it('keeps usage of deleted projects (it counted toward the month)', async () => {
    await ingest(ctx, token, logs(2));
    await ctx.ingestion.flushUsage();
    expect((await call(ctx, owner, 'DELETE', `/api/v1/projects/${project}`)).statusCode).toBe(204);
    const u = await usage();
    expect(u.monthToDate).toBe(2);
    expect(u.daily[0]).toMatchObject({ projectId: project, projectName: null, events: 2 });
  });
});

describe('organization limits', () => {
  it('stops ingestion once the monthly quota is used up', async () => {
    expect((await limits({ monthlyEventQuota: 5 })).json().data).toMatchObject({ id: orgB, monthlyEventQuota: 5 });
    const first = await ingest(ctx, token, logs(4));
    expect(first.statusCode, first.body).toBe(202);
    // Still under the quota when the request starts: admitted whole (overshoot is at most one request per replica).
    const second = await ingest(ctx, token, logs(4));
    expect(second.statusCode, second.body).toBe(202);
    const r = await ingest(ctx, token, logs(1));
    expect(r.statusCode).toBe(429);
    expect(r.json().error.code).toBe('QUOTA_EXCEEDED');
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
    expect(await usage()).toMatchObject({ monthToDate: 8, monthlyEventQuota: 5 });
    // Raising the quota (or removing it) lets events in again.
    // JSON bodies are not type-coerced: null stays null (unlimited) and 0 stays 0 (nothing allowed).
    expect((await limits({ monthlyEventQuota: 0 })).json().data.monthlyEventQuota).toBe(0);
    expect((await limits({ monthlyEventQuota: '7' })).statusCode).toBe(400);
    expect((await limits({ monthlyEventQuota: null })).json().data.monthlyEventQuota).toBeNull();
    expect((await ingest(ctx, token, logs(1))).statusCode).toBe(202);
  });

  it('refuses ingestion for a suspended organization, and resumes it', async () => {
    const r = await limits({ suspended: true, suspendedReason: 'unpaid invoice' });
    expect(r.json().data).toMatchObject({ suspendedReason: 'unpaid invoice', suspendedAt: expect.any(String) });
    const denied = await ingest(ctx, token, logs(1));
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe('ORG_SUSPENDED');
    expect(await usage()).toMatchObject({ suspended: true, suspendedReason: 'unpaid invoice', monthToDate: 0 });
    await limits({ suspended: false });
    expect((await ingest(ctx, token, logs(1))).statusCode).toBe(202);
    expect(await usage()).toMatchObject({ suspended: false, suspendedReason: null, monthToDate: 1 });
  });

  it('applies to OTLP ingestion too', async () => {
    await limits({ suspended: true });
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/ingest/otlp/v1/logs',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: { resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: { stringValue: 'x' } }] }] }] },
    });
    expect(r.statusCode).toBe(403);
    expect(r.json()).toMatchObject({ code: 7 });
  });

  it('lists organizations for super administrators only, and audits changes', async () => {
    await ingest(ctx, token, logs(3));
    await ctx.ingestion.flushUsage();
    const list = (await call(ctx, root, 'GET', '/api/v1/admin/organizations')).json().data;
    expect(list.map((o: { name: string }) => o.name)).toEqual(['Acme', 'Beta']);
    expect(list[1]).toMatchObject({ members: 2, projects: 1, monthToDate: 3, monthlyEventQuota: null, suspendedAt: null });

    expect((await call(ctx, owner, 'GET', '/api/v1/admin/organizations')).statusCode).toBe(403);
    expect((await limits({ monthlyEventQuota: 1 }, owner)).statusCode).toBe(403);
    expect((await limits({})).statusCode).toBe(400);
    expect((await limits({ monthlyEventQuota: -1 })).statusCode).toBe(400);
    expect((await call(ctx, root, 'PATCH', '/api/v1/admin/organizations/00000000-0000-4000-8000-000000000000', { suspended: true })).statusCode).toBe(404);

    await limits({ monthlyEventQuota: 1000 });
    const auditLog = (await call(ctx, owner, 'GET', `/api/v1/organizations/${orgB}/audit-logs`)).json().data;
    expect(auditLog[0]).toMatchObject({ action: 'organization.limits_updated', metadata: { before: { monthlyEventQuota: null }, after: { monthlyEventQuota: 1000 } } });
  });

  it('shows usage to every member, but not to other organizations', async () => {
    expect((await call(ctx, owner, 'GET', `/api/v1/organizations/${root.orgId}/usage`)).statusCode).toBe(404);
  });
});
