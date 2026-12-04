import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLogger, previousMonth } from '@moooni/shared';
import { BillingJob } from '@moooni/worker';
import { PASSWORD, call, createCtx, createProject, login, setupAdmin, type Ctx, type Session } from './helpers.ts';

/** Monthly usage reports and the billing hook (ADR 0032). */
const SECRET = 'billing-secret-0123456789';
let ctx: Ctx;
let admin: Session;
let shop: string;
let blog: string;

// Billing receiver: answers with `status` and records what it got.
const got: { headers: http.IncomingHttpHeaders; body: string }[] = [];
let status = 200;
const receiver = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    got.push({ headers: req.headers, body });
    res.writeHead(status).end();
  });
});
let hookUrl = '';

beforeAll(async () => {
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  hookUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/billing?token=abc`;
  ctx = await createCtx({ BILLING_WEBHOOK_URL: hookUrl, BILLING_WEBHOOK_SECRET: SECRET });
});
afterAll(async () => {
  receiver.close();
  await ctx.close();
});
beforeEach(async () => {
  await ctx.reset();
  admin = await setupAdmin(ctx);
  shop = await createProject(ctx, admin, admin.orgId, 'Shop');
  blog = await createProject(ctx, admin, admin.orgId, '=Blog');
  got.length = 0;
  status = 200;
});

const usage = (rows: [projectId: string, day: string, eventType: string, events: number][], orgId = admin.orgId) =>
  ctx.s.usage.increment(rows.map(([projectId, day, eventType, events]) => ({ organizationId: orgId, projectId, day, eventType, events })));

describe('usage reports', () => {
  it('reports an organization\'s month by type, project and day, limited to the member\'s projects', async () => {
    await usage([
      [shop, '2026-11-02', 'LOG', 100],
      [shop, '2026-11-03', 'ERROR', 5],
      [blog, '2026-11-03', 'LOG', 20],
      [shop, '2026-10-31', 'LOG', 999], // other month
    ]);
    const r = await call(ctx, admin, 'GET', `/api/v1/organizations/${admin.orgId}/usage/report?month=2026-11`);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().data).toEqual({
      month: '2026-11',
      from: '2026-11-01',
      to: '2026-11-30',
      events: 125,
      byEventType: { LOG: 120, ERROR: 5 },
      monthlyEventQuota: null,
      projects: [
        { projectId: shop, projectName: 'Shop', events: 105, byEventType: { LOG: 100, ERROR: 5 } },
        { projectId: blog, projectName: '=Blog', events: 20, byEventType: { LOG: 20 } },
      ],
      daily: [
        { day: '2026-11-02', events: 100 },
        { day: '2026-11-03', events: 25 },
      ],
    });
    expect((await call(ctx, admin, 'GET', `/api/v1/organizations/${admin.orgId}/usage/report?month=2026-13`)).statusCode).toBe(400);

    const file = await call(ctx, admin, 'GET', `/api/v1/organizations/${admin.orgId}/usage/report.csv?month=2026-11`);
    expect(file.headers['content-type']).toContain('text/csv');
    expect(file.headers['content-disposition']).toBe('attachment; filename="usage-acme-2026-11.csv"');
    expect(file.body.split('\r\n')).toEqual([
      'day,project_id,project_name,event_type,events',
      `2026-11-02,${shop},Shop,LOG,100`,
      ...[`2026-11-03,${shop},Shop,ERROR,5`, `2026-11-03,${blog},'=Blog,LOG,20`].sort(),
      '',
    ]);

    // A developer limited to Shop sees Shop only (ADR 0030).
    await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/members`, { email: 'dev@acme.test', name: 'Dev', password: PASSWORD, role: 'DEVELOPER' });
    const dev = await login(ctx, 'dev@acme.test');
    await call(ctx, admin, 'PATCH', `/api/v1/organizations/${admin.orgId}/members/${dev.userId}`, { projectIds: [shop] });
    const mine = (await call(ctx, dev, 'GET', `/api/v1/organizations/${admin.orgId}/usage/report?month=2026-11`)).json().data;
    expect(mine.events).toBe(105);
    expect(mine.projects.map((p: { projectId: string }) => p.projectId)).toEqual([shop]);
  });

  it('reports every organization to super administrators only', async () => {
    const beta = (await call(ctx, admin, 'POST', '/api/v1/organizations', { name: 'Beta' })).json().data.id as string;
    const betaShop = await createProject(ctx, admin, beta, 'Beta shop');
    await usage([[shop, '2026-11-02', 'LOG', 10], [shop, '2026-11-02', 'TRANSACTION', 3]]);
    await usage([[betaShop, '2026-11-09', 'LOG', 40]], beta);
    const r = (await call(ctx, admin, 'GET', '/api/v1/admin/usage/report?month=2026-11')).json().data;
    expect(r.events).toBe(53);
    expect(r.organizations.map((o: { name: string; events: number }) => [o.name, o.events])).toEqual([['Beta', 40], ['Acme', 13]]);
    const file = await call(ctx, admin, 'GET', '/api/v1/admin/usage/report.csv?month=2026-11');
    const lines = file.body.trim().split('\r\n');
    expect(lines[0]).toBe('organization_id,organization,slug,events,events_log,events_transaction,monthly_event_quota,suspended');
    expect(lines[1]).toBe(`${beta},Beta,beta,40,40,0,,no`);

    await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/members`, { email: 'owner@acme.test', name: 'O', password: PASSWORD, role: 'ORGANIZATION_OWNER' });
    const owner = await login(ctx, 'owner@acme.test');
    for (const url of ['/api/v1/admin/usage/report', '/api/v1/admin/usage/report.csv', '/api/v1/admin/billing']) expect((await call(ctx, owner, 'GET', url)).statusCode, url).toBe(403);
  });
});

describe('billing hook', () => {
  let now = new Date();
  const job = () => new BillingJob(ctx.s.prisma, ctx.s.usage, createLogger('test', 'silent'), { webhookUrl: hookUrl, webhookSecret: SECRET, now: () => now });
  const period = () => previousMonth(new Date(now.getTime() - 3_600_000));

  beforeEach(async () => {
    now = new Date();
    // The organization existed during the reported month.
    await ctx.s.prisma.organization.update({ where: { id: admin.orgId }, data: { createdAt: new Date('2020-01-01T00:00:00Z'), monthlyEventQuota: 1_000_000 } });
  });

  it('sends one signed report per organization for the closed month, retrying until accepted', async () => {
    const month = period();
    await usage([[shop, `${month}-15`, 'LOG', 70], [blog, `${month}-16`, 'ERROR', 2]]);
    await call(ctx, admin, 'POST', '/api/v1/organizations', { name: 'Newco' }); // created after the month: no report
    status = 503;
    const j = job();
    expect(await j.close()).toBe(1);
    expect(await j.close()).toBe(0); // idempotent
    expect(await j.deliver()).toBe(0);
    expect(got).toHaveLength(1);
    const failed = await ctx.s.prisma.billingReport.findFirstOrThrow();
    expect(failed).toMatchObject({ status: 'pending', attempts: 1, lastError: 'HTTP 503' });
    expect(await j.deliver()).toBe(0); // not due yet
    expect(got).toHaveLength(1);

    status = 200;
    now = new Date(now.getTime() + 61_000);
    expect(await j.deliver()).toBe(1);
    expect(got).toHaveLength(2);
    const { headers, body } = got[1]!;
    expect(headers['x-moooni-event']).toBe('usage.monthly');
    expect(headers['x-moooni-delivery']).toBe(failed.id);
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(headers['x-moooni-signature']))!;
    expect(v1).toBe(createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex'));
    expect(body).toBe(got[0]!.body); // same frozen payload on every attempt
    expect(JSON.parse(body)).toEqual({
      id: failed.id,
      type: 'usage.monthly',
      version: 1,
      createdAt: expect.any(String),
      period: { month, from: `${month}-01`, to: expect.stringMatching(new RegExp(`^${month}-(28|29|30|31)$`)) },
      organization: { id: admin.orgId, name: 'Acme', slug: 'acme', monthlyEventQuota: 1_000_000 },
      usage: {
        events: 72,
        byEventType: { LOG: 70, ERROR: 2 },
        projects: [
          { projectId: shop, name: 'Shop', events: 70, byEventType: { LOG: 70 } },
          { projectId: blog, name: '=Blog', events: 2, byEventType: { ERROR: 2 } },
        ],
      },
    });
    expect(await ctx.s.prisma.billingReport.findFirstOrThrow()).toMatchObject({ status: 'sent', attempts: 2, lastError: null });
  });

  it('gives up after 20 attempts; a super administrator sees it and sends it again', async () => {
    status = 500;
    const j = job();
    await j.close();
    const r = await ctx.s.prisma.billingReport.findFirstOrThrow();
    await ctx.s.prisma.billingReport.update({ where: { id: r.id }, data: { attempts: 19 } });
    await j.deliver();
    expect(await ctx.s.prisma.billingReport.findFirstOrThrow()).toMatchObject({ status: 'failed', attempts: 20 });

    const list = (await call(ctx, admin, 'GET', '/api/v1/admin/billing?status=failed')).json();
    expect(list.configured).toBe(true);
    expect(list.endpoint).toBe(new URL(hookUrl).origin); // no path or token
    expect(list.data).toEqual([expect.objectContaining({ id: r.id, organizationName: 'Acme', period: period(), status: 'failed', lastError: 'HTTP 500' })]);

    status = 200;
    expect((await call(ctx, admin, 'POST', `/api/v1/admin/billing/reports/${r.id}/resend`)).statusCode).toBe(204);
    expect((await call(ctx, admin, 'POST', '/api/v1/admin/billing/reports/00000000-0000-4000-8000-000000000000/resend')).statusCode).toBe(404);
    now = new Date(Date.now() + 1000); // the API schedules the resend at its own clock
    expect(await j.deliver()).toBe(1);
    expect(got.at(-1)!.headers['x-moooni-delivery']).toBe(r.id);
    expect(await ctx.s.prisma.auditLog.count({ where: { action: 'platform.billing_report_resent', targetId: r.id } })).toBe(1);
  });

  it('reports a timeout as a failed attempt', async () => {
    const slow = new BillingJob(ctx.s.prisma, ctx.s.usage, createLogger('test', 'silent'), {
      webhookUrl: hookUrl,
      webhookSecret: SECRET,
      now: () => now,
      timeoutMs: 50,
      fetch: (_u, init) => new Promise((_r, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))),
    });
    await slow.close();
    expect(await slow.deliver()).toBe(0);
    expect(await ctx.s.prisma.billingReport.findFirstOrThrow()).toMatchObject({ status: 'pending', lastError: 'timed out' });
  });
});
