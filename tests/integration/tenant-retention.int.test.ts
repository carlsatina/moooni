import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PASSWORD, call, createCtx, login, createKey, createProject, drain, ingest, setupAdmin, telemetryRows, type Ctx, type Session } from './helpers.ts';

/** Per-organization and per-project retention (ADR 0027), on whichever storage engine the suite runs. */
let ctx: Ctx;
let s: Session;
let inherits: string; // follows the organization's override
let own: string; // has its own override
let other: string; // second organization, no overrides
let org2: string;

beforeAll(async () => (ctx = await createCtx({ RETENTION_LOGS_DAYS: '14', RETENTION_ERRORS_DAYS: '30' })));
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  s = await setupAdmin(ctx);
  inherits = await createProject(ctx, s, s.orgId, 'Inherits');
  own = await createProject(ctx, s, s.orgId, 'Own');
  org2 = (await call(ctx, s, 'POST', '/api/v1/organizations', { name: 'Other' })).json().data.id;
  other = await createProject(ctx, s, org2, 'Elsewhere');
});

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const logs = (...days: number[]) => days.map((d) => ({ event_type: 'LOG', severity: 'INFO', timestamp: ago(d), data: { message: `${d}d` } }));
const errorAt = (d: number, type: string) => ({ event_type: 'ERROR', severity: 'ERROR', timestamp: ago(d), data: { exceptions: [{ type, value: 'boom' }] } });
const send = async (projectId: string, events: object[]) => {
  const { token } = await createKey(ctx, s, { type: 'SERVER_INGEST', projectId }, projectId === other ? org2 : s.orgId);
  expect((await ingest(ctx, token, events)).json().accepted).toBe(events.length);
};
const messages = async (projectId: string) => (await telemetryRows(ctx, 'logs', { projectId, orderBy: 'message' })).map((r) => r.message);

describe('tenant retention', () => {
  it('reports platform, overrides and effective retention, and only allows shortening', async () => {
    const r = (await call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/retention`)).json().data;
    expect(r.platform).toMatchObject({ logs: 14, errors: 30 });
    expect(r.organization).toEqual({});
    expect(r.effective).toEqual(r.platform);

    const bad = await call(ctx, s, 'PUT', `/api/v1/organizations/${s.orgId}/retention`, { logs: 15 });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.message).toContain('logs ≤ 14 days');
    expect((await call(ctx, s, 'PUT', `/api/v1/organizations/${s.orgId}/retention`, { logs: 0 })).statusCode).toBe(400);
    expect((await call(ctx, s, 'PUT', `/api/v1/organizations/${s.orgId}/retention`, { bogus: 3 })).json().data.organization).toEqual({});

    await call(ctx, s, 'PUT', `/api/v1/organizations/${s.orgId}/retention`, { logs: 3, errors: 10 });
    const p = (await call(ctx, s, 'PUT', `/api/v1/projects/${own}/retention`, { logs: 7 })).json().data;
    expect(p).toMatchObject({ organization: { logs: 3, errors: 10 }, project: { logs: 7 }, effective: { logs: 7, errors: 10, traces: r.platform.traces } });
    const audit = (await call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/audit-logs`)).json().data;
    expect(audit.map((a: { action: string }) => a.action)).toEqual(expect.arrayContaining(['organization.retention_updated', 'project.retention_updated']));
  });

  it('deletes data older than the effective retention, per project, and leaves everyone else alone', async () => {
    for (const p of [inherits, own, other]) await send(p, logs(1, 4, 6)); // ingestion takes events ≤ 7 days old
    await send(inherits, [errorAt(1, 'Recent'), errorAt(5, 'Old')]);
    await drain(ctx);
    await call(ctx, s, 'PUT', `/api/v1/organizations/${s.orgId}/retention`, { logs: 2, errors: 3 });
    await call(ctx, s, 'PUT', `/api/v1/projects/${own}/retention`, { logs: 5 });

    await ctx.maintenance.runOnce();
    expect(await messages(inherits)).toEqual(['1d']);
    expect(await messages(own)).toEqual(['1d', '4d']);
    expect(await messages(other)).toEqual(['1d', '4d', '6d']);
    // The issue whose only occurrence is now outside the retention goes too.
    const issues = (await call(ctx, s, 'GET', `/api/v1/projects/${inherits}/issues`)).json().data;
    expect(issues.map((i: { title: string }) => i.title)).toEqual([expect.stringContaining('Recent')]);

    // Removing the override stops further deletion (deleted data is gone for good).
    await call(ctx, s, 'PUT', `/api/v1/organizations/${s.orgId}/retention`, {});
    await send(inherits, logs(5));
    await drain(ctx);
    await ctx.maintenance.runOnce();
    expect(await messages(inherits)).toEqual(['1d', '5d']);
  });

  it('needs project:manage / org:update to change, and hides other tenants', async () => {
    await call(ctx, s, 'POST', `/api/v1/organizations/${s.orgId}/members`, { email: 'v@acme.test', name: 'Vi', password: PASSWORD, role: 'VIEWER' });
    const v = await login(ctx, 'v@acme.test');
    const as = (method: 'GET' | 'PUT', url: string, payload?: object) => call(ctx, v, method, url, payload);
    expect((await as('GET', `/api/v1/projects/${own}/retention`)).statusCode).toBe(200);
    expect((await as('PUT', `/api/v1/projects/${own}/retention`, { logs: 1 })).statusCode).toBe(403);
    expect((await as('PUT', `/api/v1/organizations/${s.orgId}/retention`, { logs: 1 })).statusCode).toBe(403);
    expect((await as('GET', `/api/v1/projects/${other}/retention`)).statusCode).toBe(404);
  });
});
