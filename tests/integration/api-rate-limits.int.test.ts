import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { call, createCtx, setupAdmin, type Ctx } from './helpers.ts';

/**
 * API rate limits shared by every API replica through Redis (ADR 0040). The fallback to process-local buckets when
 * Redis is down is the limiter's own behaviour, tested in rate-limiter.int.test.ts.
 */
const url = process.env.TEST_REDIS_URL;
const prefix = `test:${randomBytes(6).toString('hex')}:`;
let a: Ctx; // API replica 1
let b: Ctx; // API replica 2
let local1: Ctx; // PostgreSQL queue: process-local limits
let local2: Ctx;
let redis: Redis;

describe.runIf(!!url)('API rate limits across replicas', () => {
  beforeAll(async () => {
    const shared = { QUEUE_DRIVER: 'redis', REDIS_URL: url!, QUEUE_PREFIX: prefix };
    a = await createCtx(shared);
    b = await createCtx(shared);
    local1 = await createCtx({ QUEUE_DRIVER: 'pg' });
    local2 = await createCtx({ QUEUE_DRIVER: 'pg' });
    redis = new Redis(url!);
    await a.reset();
    await setupAdmin(a, 'admin@example.com');
  });
  afterAll(async () => {
    redis?.disconnect();
    for (const c of [a, b, local1, local2]) await c?.close();
  });

  const login = (c: Ctx, email: string, ip: string) =>
    c.app.inject({ method: 'POST', url: '/api/v1/auth/login', remoteAddress: ip, payload: { email, password: 'wrong password, long enough' } });

  it('shares the sign-in budget: 10 attempts per address and account in total, not per replica', async () => {
    const ip = '203.0.113.10';
    const codes: number[] = [];
    for (let i = 0; i < 10; i++) codes.push((await login(i % 2 ? b : a, 'admin@example.com', ip)).statusCode);
    expect(codes).toEqual(Array(10).fill(401));
    const over = await login(b, 'admin@example.com', ip);
    expect(over.statusCode).toBe(429);
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    expect((await login(a, 'admin@example.com', ip)).statusCode).toBe(429);
    // Another address still has its own budget.
    expect((await login(a, 'admin@example.com', '203.0.113.11')).statusCode).toBe(401);
  });

  it('shares the per-address budget across accounts and replicas', async () => {
    const ip = '203.0.113.20';
    for (let i = 0; i < 30; i++) expect((await login(i % 2 ? b : a, `user${i}@example.com`, ip)).statusCode).toBe(401);
    expect((await login(a, 'someone@example.com', ip)).statusCode).toBe(429);
  });

  it('applies to other limits too (password reset confirm, per address)', async () => {
    const ip = '203.0.113.30';
    const confirm = (c: Ctx) =>
      c.app.inject({ method: 'POST', url: '/api/v1/auth/password-reset/confirm', remoteAddress: ip, payload: { token: 'x'.repeat(43), password: 'a new long password here' } });
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push((await confirm(i % 2 ? b : a)).statusCode);
    expect(codes.slice(0, 20).every((c) => c !== 429)).toBe(true);
    expect(codes[20]).toBe(429);
  });

  it('keeps addresses and e-mail addresses out of Redis key names', async () => {
    const keys = await redis.keys(`${prefix}rl:api:*`);
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) {
      expect(k).toMatch(new RegExp(`^${prefix}rl:api:[a-z-]+:[0-9a-f]{64}$`));
      expect(k).not.toMatch(/@|203\.0\.113/);
    }
  });

  it('stays per process on the PostgreSQL queue', async () => {
    const ip = '203.0.113.40';
    for (let i = 0; i < 10; i++) expect((await login(local1, 'admin@example.com', ip)).statusCode).toBe(401);
    expect((await login(local1, 'admin@example.com', ip)).statusCode).toBe(429);
    expect((await login(local2, 'admin@example.com', ip)).statusCode).toBe(401); // its own budget
  });

  it('limits monitor tests per user across replicas', async () => {
    const admin = await setupAdminSession();
    const project = (await call(a, admin, 'POST', `/api/v1/organizations/${admin.orgId}/projects`, { name: 'P' })).json().data.id;
    const body = { check: { kind: 'http', url: 'http://192.0.2.1/', method: 'GET' }, timeoutMs: 1000 };
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push((await call(i % 2 ? b : a, admin, 'POST', `/api/v1/projects/${project}/monitors/test`, body)).statusCode);
    expect(codes.slice(0, 20).every((c) => c !== 429)).toBe(true);
    expect(codes[20]).toBe(429);
  });
});

/** A session for the admin created in beforeAll, from an address of its own. */
async function setupAdminSession() {
  const res = await a.app.inject({ method: 'POST', url: '/api/v1/auth/login', remoteAddress: '198.51.100.99', payload: { email: 'admin@example.com', password: 'correct horse battery staple' } });
  expect(res.statusCode, res.body).toBe(200);
  const body = res.json();
  const c = res.cookies.find((x) => x.name === 'moooni_session')!;
  return { cookie: `moooni_session=${c.value}`, csrf: body.csrfToken as string, userId: body.user.id as string, orgId: body.organizations[0].id as string };
}
