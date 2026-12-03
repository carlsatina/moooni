import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  PASSWORD,
  call,
  createCtx,
  createKey,
  createProject,
  drain,
  ingest,
  login,
  setupAdmin,
  type Ctx,
  type Session,
} from './helpers.ts';

let ctx: Ctx;
beforeAll(async () => (ctx = await createCtx()));
afterAll(() => ctx.close());

/** Two organizations: A (owned by super admin, with alice as ADMIN) and B (bob as OWNER). */
let root: Session, alice: Session, bob: Session, viewer: Session;
let orgA: string, orgB: string, projA: string, projB: string;

beforeEach(async () => {
  await ctx.reset();
  root = await setupAdmin(ctx);
  orgA = root.orgId;
  const b = await call(ctx, root, 'POST', '/api/v1/organizations', { name: 'Beta' });
  orgB = b.json().data.id;
  await call(ctx, root, 'POST', `/api/v1/organizations/${orgA}/members`, {
    email: 'alice@example.com',
    name: 'Alice',
    password: PASSWORD,
    role: 'ADMIN',
  });
  await call(ctx, root, 'POST', `/api/v1/organizations/${orgA}/members`, {
    email: 'viewer@example.com',
    name: 'Vi',
    password: PASSWORD,
    role: 'VIEWER',
  });
  await call(ctx, root, 'POST', `/api/v1/organizations/${orgB}/members`, {
    email: 'bob@example.com',
    name: 'Bob',
    password: PASSWORD,
    role: 'ORGANIZATION_OWNER',
  });
  alice = await login(ctx, 'alice@example.com');
  bob = await login(ctx, 'bob@example.com');
  viewer = await login(ctx, 'viewer@example.com');
  projA = await createProject(ctx, root, orgA, 'A');
  projB = await createProject(ctx, root, orgB, 'B');
});

describe('tenant isolation', () => {
  it('lists only organizations the user belongs to', async () => {
    const r = await call(ctx, alice, 'GET', '/api/v1/organizations');
    expect(r.json().data.map((o: { id: string }) => o.id)).toEqual([orgA]);
  });

  it('hides other organizations and their resources as 404', async () => {
    for (const url of [
      `/api/v1/organizations/${orgB}`,
      `/api/v1/organizations/${orgB}/projects`,
      `/api/v1/organizations/${orgB}/members`,
      `/api/v1/organizations/${orgB}/api-keys`,
      `/api/v1/projects/${projB}`,
      `/api/v1/projects/${projB}/logs`,
      `/api/v1/projects/${projB}/applications`,
    ]) {
      expect((await call(ctx, alice, 'GET', url)).statusCode, url).toBe(404);
    }
    expect(
      (await call(ctx, alice, 'POST', `/api/v1/organizations/${orgB}/projects`, { name: 'evil' })).statusCode,
    ).toBe(404);
    expect((await call(ctx, alice, 'DELETE', `/api/v1/projects/${projB}`)).statusCode).toBe(404);
  });

  it('cannot create keys for another organization’s project', async () => {
    const r = await call(ctx, alice, 'POST', `/api/v1/organizations/${orgA}/api-keys`, {
      name: 'x',
      type: 'SERVER_INGEST',
      projectId: projB,
    });
    expect(r.statusCode).toBe(404);
  });

  it('ingested telemetry is visible only inside its own tenant', async () => {
    const kA = await createKey(ctx, root, { type: 'SERVER_INGEST', projectId: projA }, orgA);
    const kB = await createKey(ctx, bob, { type: 'SERVER_INGEST', projectId: projB }, orgB);
    // Client-supplied project ids are ignored: tenancy comes from the key.
    await ingest(ctx, kA.token, [{ event_type: 'LOG', project_id: projB, data: { message: 'from A' } }]);
    await ingest(ctx, kB.token, [{ event_type: 'LOG', data: { message: 'from B' } }]);
    await drain(ctx);
    const a = await call(ctx, alice, 'GET', `/api/v1/projects/${projA}/logs`);
    expect(a.json().data.map((l: { message: string }) => l.message)).toEqual(['from A']);
    const b = await call(ctx, bob, 'GET', `/api/v1/projects/${projB}/logs`);
    expect(b.json().data.map((l: { message: string }) => l.message)).toEqual(['from B']);
  });

  it('rejects application ids from another project', async () => {
    const appB = (
      await call(ctx, bob, 'POST', `/api/v1/projects/${projB}/applications`, { name: 'web', type: 'WEBSITE' })
    ).json().data.id;
    const kA = await createKey(ctx, root, { type: 'SERVER_INGEST', projectId: projA }, orgA);
    const r = await ingest(ctx, kA.token, [
      { event_type: 'LOG', application_id: appB, data: { message: 'x' } },
    ]);
    expect(r.json().rejected[0].reason).toBe('unknown_application');
  });

  it('management API keys are scoped to their organization and role', async () => {
    const admin = await createKey(ctx, root, { type: 'ADMIN_API' }, orgA);
    const ro = await createKey(ctx, root, { type: 'READ_ONLY' }, orgA);
    expect(
      (await call(ctx, { bearer: admin.token }, 'GET', `/api/v1/organizations/${orgB}/projects`)).statusCode,
    ).toBe(404);
    expect(
      (
        await call(ctx, { bearer: admin.token }, 'POST', `/api/v1/organizations/${orgA}/projects`, {
          name: 'via key',
        })
      ).statusCode,
    ).toBe(201);
    expect((await call(ctx, { bearer: ro.token }, 'GET', `/api/v1/projects/${projA}/logs`)).statusCode).toBe(
      200,
    );
    expect(
      (
        await call(ctx, { bearer: ro.token }, 'POST', `/api/v1/organizations/${orgA}/projects`, {
          name: 'nope',
        })
      ).statusCode,
    ).toBe(403);
    // Ingestion keys are not management credentials.
    const ingestKey = await createKey(ctx, root, { type: 'BROWSER_INGEST', projectId: projA }, orgA);
    expect(
      (await call(ctx, { bearer: ingestKey.token }, 'GET', `/api/v1/projects/${projA}/logs`)).statusCode,
    ).toBe(401);
  });

  it('enforces role permissions inside an organization', async () => {
    expect((await call(ctx, viewer, 'GET', `/api/v1/projects/${projA}/logs`)).statusCode).toBe(200);
    expect(
      (await call(ctx, viewer, 'POST', `/api/v1/organizations/${orgA}/projects`, { name: 'x' })).statusCode,
    ).toBe(403);
    expect((await call(ctx, viewer, 'GET', `/api/v1/organizations/${orgA}/api-keys`)).statusCode).toBe(403);
    expect((await call(ctx, viewer, 'GET', `/api/v1/organizations/${orgA}/audit-logs`)).statusCode).toBe(403);
    expect((await call(ctx, alice, 'GET', '/api/v1/admin/system')).statusCode).toBe(403);
    expect((await call(ctx, root, 'GET', '/api/v1/admin/system')).statusCode).toBe(200);
  });

  it('prevents privilege escalation and removing the last owner', async () => {
    const r = await call(ctx, alice, 'PATCH', `/api/v1/organizations/${orgA}/members/${alice.userId}`, {
      role: 'ORGANIZATION_OWNER',
    });
    expect(r.statusCode).toBe(403);
    // root created org B, so it is a co-owner; bob removes root, then cannot remove himself.
    expect(
      (await call(ctx, bob, 'DELETE', `/api/v1/organizations/${orgB}/members/${root.userId}`)).statusCode,
    ).toBe(204);
    const last = await call(ctx, bob, 'DELETE', `/api/v1/organizations/${orgB}/members/${bob.userId}`);
    expect(last.statusCode).toBe(409);
  });
});
