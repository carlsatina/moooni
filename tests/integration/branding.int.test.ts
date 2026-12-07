import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '@moooni/shared';
import { AlertEngine } from '@moooni/worker';
import { PASSWORD, call, createCtx, login, setupAdmin, type Ctx, type Session } from './helpers.ts';

/** White-label branding (ADR 0031). */
const web = mkdtempSync(join(tmpdir(), 'moooni-web-'));
writeFileSync(
  join(web, 'index.html'),
  '<!doctype html><html><head><link rel="icon" href="/favicon.png" type="image/png" /><link rel="apple-touch-icon" href="/apple-touch-icon.png" /><title>Moooni</title></head><body><div id="app"></div></body></html>',
);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);

let ctx: Ctx;
let admin: Session;
let member: Session;
beforeAll(async () => (ctx = await createCtx({ WEB_DIST_DIR: web })));
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  admin = await setupAdmin(ctx);
  await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/members`, { email: 'dev@acme.test', name: 'Dev', password: PASSWORD, role: 'ADMIN' });
  member = await login(ctx, 'dev@acme.test');
});

const upload = (s: Session, kind: string, body: Buffer | string, type: string) =>
  ctx.app.inject({ method: 'PUT', url: `/api/v1/admin/branding/assets/${kind}`, headers: { cookie: s.cookie, 'x-csrf-token': s.csrf, 'content-type': type }, payload: body });

describe('branding', () => {
  it('starts with the defaults, readable without signing in', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/api/v1/branding' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ productName: 'Moooni', primaryColor: null, showPoweredBy: true, logoUrl: null, faviconUrl: null });
  });

  it('only super administrators change it; changes are validated and audited', async () => {
    const body = { productName: 'Acme Watch', primaryColor: '#FF6600', supportUrl: 'https://help.acme.test', loginMessage: 'Use your Acme account.', showPoweredBy: false };
    expect((await call(ctx, member, 'PUT', '/api/v1/admin/branding', body)).statusCode).toBe(403);
    for (const bad of [{ ...body, primaryColor: 'red' }, { ...body, supportUrl: 'javascript:alert(1)' }, { ...body, productName: '' }])
      expect((await call(ctx, admin, 'PUT', '/api/v1/admin/branding', bad)).statusCode).toBe(400);
    const r = await call(ctx, admin, 'PUT', '/api/v1/admin/branding', body);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ productName: 'Acme Watch', primaryColor: '#ff6600', supportUrl: 'https://help.acme.test', supportEmail: null, showPoweredBy: false });
    expect((await ctx.app.inject({ method: 'GET', url: '/api/v1/branding' })).json().loginMessage).toBe('Use your Acme account.');
    expect(await ctx.s.prisma.auditLog.count({ where: { action: 'platform.branding_updated' } })).toBe(1);
  });

  it('serves index.html with the name, favicon and color applied before first paint', async () => {
    await call(ctx, admin, 'PUT', '/api/v1/admin/branding', { productName: 'Acme <Watch>', primaryColor: '#ffcc00' });
    expect((await upload(admin, 'favicon', PNG, 'image/png')).statusCode).toBe(200);
    for (const url of ['/', '/issues', '/index.html']) {
      const r = await ctx.app.inject({ method: 'GET', url });
      expect(r.statusCode, url).toBe(200);
      expect(r.headers['content-type']).toContain('text/html');
      expect(r.headers['content-security-policy']).toContain("script-src 'self'");
      expect(r.body).toContain('<title>Acme &#60;Watch&#62;</title>');
      expect(r.body).toMatch(/<link rel="icon" href="\/api\/v1\/branding\/assets\/favicon\?v=[0-9a-f]{12}" type="image\/png" \/>/);
      expect(r.body).toContain('--primary:#ffcc00;--primary-foreground:#111111');
    }
  });

  it('accepts images only of the stated type and serves them safely', async () => {
    expect((await upload(member, 'logo', PNG, 'image/png')).statusCode).toBe(403);
    expect((await upload(admin, 'logo', Buffer.from('<html>not an image</html>'), 'image/png')).statusCode).toBe(400);
    expect((await upload(admin, 'logo', PNG, 'text/html')).statusCode).toBe(415);
    expect((await upload(admin, 'banner', PNG, 'image/png')).statusCode).toBe(400);
    expect((await upload(admin, 'logo', Buffer.concat([PNG, Buffer.alloc(600 * 1024)]), 'image/png')).statusCode).toBe(413);

    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>alert(1)</script><rect width="10" height="10"/></svg>';
    const up = await upload(admin, 'logo', svg, 'image/svg+xml');
    expect(up.statusCode, up.body).toBe(200);
    const logoUrl = up.json().logoUrl as string;
    const img = await ctx.app.inject({ method: 'GET', url: logoUrl });
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toContain('image/svg+xml');
    expect(img.headers['content-security-policy']).toContain('sandbox');
    expect(img.headers['content-security-policy']).toContain("default-src 'none'");
    expect(img.headers['cache-control']).toContain('immutable');
    expect(img.body).toBe(svg);

    const removed = await call(ctx, admin, 'DELETE', '/api/v1/admin/branding/assets/logo');
    expect(removed.json().logoUrl).toBeNull();
    expect((await ctx.app.inject({ method: 'GET', url: '/api/v1/branding/assets/logo' })).statusCode).toBe(404);
    expect((await ctx.s.prisma.auditLog.findMany({ where: { action: { startsWith: 'platform.branding_asset' } } })).map((a) => a.action).sort()).toEqual([
      'platform.branding_asset_removed',
      'platform.branding_asset_updated',
    ]);
  });

  it('names the product in authenticator apps and notifications', async () => {
    await call(ctx, admin, 'PUT', '/api/v1/admin/branding', { productName: 'Acme Watch' });
    const setup = await call(ctx, member, 'POST', '/api/v1/auth/mfa/totp/setup', { password: PASSWORD });
    expect(setup.json().otpauthUri).toMatch(/^otpauth:\/\/totp\/Acme%20Watch%3A.*issuer=Acme%20Watch/);

    // The worker reads the setting for outgoing notifications.
    const engine = new AlertEngine(ctx.s.prisma, createLogger('test', 'silent'), { publicUrl: 'https://watch.acme.test' });
    const projectId = (await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/projects`, { name: 'Shop' })).json().data.id;
    const channel = await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/channels`, { name: 'Ops hook', type: 'webhook', config: { url: 'https://hooks.acme.test/x' } });
    expect(channel.statusCode, channel.body).toBe(201);
    const rule = await call(ctx, admin, 'POST', `/api/v1/projects/${projectId}/alert-rules`, { name: 'Site down', kind: 'uptime_down', channelIds: [channel.json().data.id] });
    expect(rule.statusCode, rule.body).toBe(201);
    const incident = await ctx.s.prisma.incident.create({ data: { organizationId: admin.orgId, projectId, title: 'Down', severity: 'critical', groupKey: 'g1', ruleIds: [rule.json().data.id], lastNotifiedAt: new Date() } });
    await engine.notifyResolved(incident);
    const jobs = await ctx.s.prisma.notificationDelivery.findMany();
    expect(jobs.length).toBeGreaterThan(0);
    expect(JSON.stringify(jobs.map((j) => j.message))).toContain('"brand":"Acme Watch"');
  });
});
