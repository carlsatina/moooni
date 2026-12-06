import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CSP } from '../../apps/api/src/app.ts';
import { PASSWORD, call, createCtx, createProject, login, setupAdmin, type Ctx, type Session } from '../integration/helpers.ts';

/**
 * Security sweep over every documented API route (taken from the app's own OpenAPI spec, so new routes are covered
 * automatically): authentication, CSRF, tenant isolation, no internal errors, response headers.
 */
let ctx: Ctx;
let root: Session; // owner of organization A
let bob: Session; // owner of organization B only
let orgA: string;
let projA: string;
let routes: { method: string; path: string }[];

/** Routes reachable without a caller (docs/security.md). */
const PUBLIC = new Set(['GET /api/v1/auth/setup-status', 'GET /api/v1/auth/providers', 'POST /api/v1/auth/setup', 'POST /api/v1/auth/login', 'POST /api/v1/auth/logout', 'POST /api/v1/auth/mfa/verify', 'GET /api/v1/branding', 'GET /api/v1/branding/assets/{kind}', 'GET /api/v1/public/status/{slug}',
  // Invitations and password reset (ADR 0037): the link token or the e-mail address is the only input.
  'GET /api/v1/auth/invitations/{token}', 'POST /api/v1/auth/invitations/{token}/accept', 'POST /api/v1/auth/password-reset', 'POST /api/v1/auth/password-reset/confirm']);
/** Streams that hold the connection open (checked separately). */
const STREAMING = new Set(['GET /api/v1/projects/{projectId}/logs/stream']);

beforeAll(async () => {
  const web = mkdtempSync(join(tmpdir(), 'moooni-web-'));
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>Moooni</title>');
  ctx = await createCtx({ WEB_DIST_DIR: web, COOKIE_SECURE: 'true' });
  await ctx.reset();
  root = await setupAdmin(ctx);
  orgA = root.orgId;
  projA = await createProject(ctx, root);
  const b = await call(ctx, root, 'POST', '/api/v1/organizations', { name: 'Beta' });
  await call(ctx, root, 'POST', `/api/v1/organizations/${b.json().data.id}/members`, { email: 'bob@example.com', name: 'Bob', password: PASSWORD, role: 'ORGANIZATION_OWNER' });
  bob = await login(ctx, 'bob@example.com');
  const spec = ctx.app.swagger() as { paths: Record<string, Record<string, unknown>> };
  routes = Object.entries(spec.paths).flatMap(([path, ops]) =>
    Object.keys(ops)
      .filter((m) => ['get', 'post', 'put', 'patch', 'delete'].includes(m))
      .map((m) => ({ method: m.toUpperCase(), path })),
  );
}, 60_000);
afterAll(() => ctx.close());

/** Fills path parameters: organization A's real ids where they exist, random UUIDs elsewhere. */
const url = (path: string) =>
  path.replace(/\{(\w+)\}/g, (_, name: string) => (name === 'orgId' ? orgA : name === 'projectId' ? projA : randomUUID()));
const key = (r: { method: string; path: string }) => `${r.method} ${r.path}`;

describe('API security sweep', () => {
  it('covers the API', () => {
    expect(routes.length).toBeGreaterThan(100);
  });

  it('refuses every non-public route without a caller (401, before the body is read)', async () => {
    const open: string[] = [];
    for (const r of routes) {
      if (PUBLIC.has(key(r))) continue;
      const res = await ctx.app.inject({ method: r.method as never, url: url(r.path), payload: r.method === 'GET' || r.method === 'DELETE' ? undefined : {} });
      if (res.statusCode !== 401) open.push(`${key(r)} → ${res.statusCode}`);
    }
    expect(open).toEqual([]);
  });

  it('refuses every cookie-authenticated write without the CSRF token (403)', async () => {
    const unprotected: string[] = [];
    for (const r of routes) {
      // Ingestion authenticates by key only and ignores cookies, so CSRF does not apply there.
      if (r.method === 'GET' || PUBLIC.has(key(r)) || r.path.startsWith('/api/v1/ingest/')) continue;
      const res = await ctx.app.inject({ method: r.method as never, url: url(r.path), headers: { cookie: root.cookie }, payload: {} });
      if (res.statusCode !== 403 || res.json().error?.message !== 'Missing or invalid CSRF token') unprotected.push(`${key(r)} → ${res.statusCode}`);
    }
    expect(unprotected).toEqual([]);
  });

  it("never shows another organization's data, and never answers 2xx or 500 to an outsider", async () => {
    const leaks: string[] = [];
    for (const r of routes) {
      if (PUBLIC.has(key(r)) || STREAMING.has(key(r)) || !/\{(orgId|projectId)\}/.test(r.path)) continue;
      const res = await call(ctx, bob, r.method, url(r.path), r.method === 'GET' || r.method === 'DELETE' ? undefined : {});
      // 404 hides existence; 400 is input rejected by validation before any lookup (reveals nothing). Never success, never
      // 403 (which would confirm the organization exists), never a crash.
      if (![400, 404].includes(res.statusCode)) leaks.push(`${key(r)} → ${res.statusCode}`);
    }
    expect(leaks).toEqual([]);
  });

  it('answers malformed input with 4xx, never an internal error', async () => {
    const crashes: string[] = [];
    for (const r of routes) {
      if (PUBLIC.has(key(r)) || STREAMING.has(key(r))) continue;
      for (const payload of [{}, { name: 'x'.repeat(10_000) }, { id: "' OR 1=1 --", from: 'not-a-date', limit: -1 }]) {
        const q = r.method === 'GET' ? `?from=not-a-date&to=x&limit=-5&cursor=%00%FF&q=${encodeURIComponent("'; DROP TABLE x;--")}` : '';
        const res = await call(ctx, root, r.method, url(r.path) + q, r.method === 'GET' || r.method === 'DELETE' ? undefined : payload);
        if (res.statusCode >= 500) crashes.push(`${key(r)} → ${res.statusCode} ${res.body.slice(0, 120)}`);
        if (res.statusCode >= 400 && /at .+\.ts:\d+|node_modules|stack/i.test(res.body)) crashes.push(`${key(r)} leaks internals: ${res.body.slice(0, 120)}`);
      }
    }
    expect(crashes).toEqual([]);
  });

  it('sets security headers; the web app gets a strict CSP and HSTS behind TLS', async () => {
    const api = await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/setup-status' });
    expect(api.headers).toMatchObject({
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'cross-origin-opener-policy': 'same-origin',
      'strict-transport-security': 'max-age=31536000',
    });
    const page = await ctx.app.inject({ method: 'GET', url: '/projects' });
    expect(page.headers['content-type']).toMatch(/^text\/html/);
    expect(page.headers['content-security-policy']).toBe(CSP);
    expect(CSP).toContain("script-src 'self'");
    expect(CSP).not.toMatch(/script-src[^;]*unsafe-(inline|eval)/);
    expect(CSP).toContain("frame-ancestors 'none'");
  });

  it('sets the session cookie HttpOnly, Secure and SameSite', async () => {
    const res = await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'admin@example.com', password: PASSWORD } });
    const c = res.cookies.find((x) => x.name === 'moooni_session')!;
    expect(c).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax', path: '/' });
  });
});
