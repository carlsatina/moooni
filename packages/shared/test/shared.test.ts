import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  SecretBox,
  TokenBuckets,
  decodeCursor,
  encodeCursor,
  randomToken,
  roleHas,
  slugify,
  uuidv7,
  isUuid,
  loadConfig,
} from '../src/index.ts';

describe('shared', () => {
  it('generates base62 tokens', () => {
    const t = randomToken(40);
    expect(t).toMatch(/^[0-9A-Za-z]{40}$/);
    expect(randomToken(40)).not.toBe(t);
  });
  it('generates sortable uuidv7', () => {
    const a = uuidv7(1_700_000_000_000);
    const b = uuidv7(1_700_000_000_001);
    expect(isUuid(a)).toBe(true);
    expect(a[14]).toBe('7');
    expect(a < b).toBe(true);
  });
  it('encrypts and decrypts secrets, detects tampering', () => {
    const box = new SecretBox(randomBytes(32).toString('base64'));
    const enc = box.encrypt('hunter2');
    expect(box.decrypt(enc)).toBe('hunter2');
    const parts = enc.split('.');
    parts[3] = Buffer.from('tampered').toString('base64url');
    expect(() => box.decrypt(parts.join('.'))).toThrow();
  });
  it('round-trips cursors and rejects garbage', () => {
    expect(decodeCursor(encodeCursor([1, 'a']), 2)).toEqual([1, 'a']);
    expect(() => decodeCursor('garbage', 2)).toThrow();
  });
  it('enforces the permission matrix', () => {
    expect(roleHas('VIEWER', 'telemetry:read')).toBe(true);
    expect(roleHas('VIEWER', 'apikey:manage')).toBe(false);
    expect(roleHas('DEVELOPER', 'apikey:read')).toBe(true);
    expect(roleHas('ADMIN', 'org:delete')).toBe(false);
    expect(roleHas('ORGANIZATION_OWNER', 'org:delete')).toBe(true);
  });
  it('token bucket limits and reports retry-after', () => {
    const tb = new TokenBuckets();
    expect(tb.take('k', 10, 5, 10, 0)).toBe(0);
    expect(tb.take('k', 5, 5, 10, 0)).toBe(1);
    expect(tb.take('k', 5, 5, 10, 1000)).toBe(0);
  });
  it('slugifies', () => expect(slugify('  Héllo World!! ')).toBe('hello-world'));
  it('validates config', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: 'x', MOOONI_ROLES: 'bogus' })).toThrow(/Unknown role/);
    expect(() => loadConfig({ DATABASE_URL: 'x', NODE_ENV: 'production' })).toThrow(/ENCRYPTION/);
    expect(loadConfig({ DATABASE_URL: 'x' }).roles.has('worker')).toBe(true);
  });
});

describe('billing hook config', () => {
  const base = { DATABASE_URL: 'postgresql://x/y' };
  it('is off by default and needs a URL and a strong secret together', () => {
    expect(loadConfig(base).billing).toBeNull();
    expect(() => loadConfig({ ...base, BILLING_WEBHOOK_URL: 'https://billing.test/hook' })).toThrow(/BILLING_WEBHOOK_SECRET/);
    expect(() => loadConfig({ ...base, BILLING_WEBHOOK_URL: 'ftp://billing.test', BILLING_WEBHOOK_SECRET: 'x'.repeat(16) })).toThrow(/http/);
    expect(loadConfig({ ...base, BILLING_WEBHOOK_URL: 'https://billing.test/hook', BILLING_WEBHOOK_SECRET: 'x'.repeat(16) }).billing).toEqual({
      webhookUrl: 'https://billing.test/hook',
      webhookSecret: 'x'.repeat(16),
    });
  });
});

describe('SMTP sender', () => {
  it('is unset by default, so notifications use the branded product name', () => {
    expect(loadConfig({ DATABASE_URL: 'postgresql://x/y' }).smtp.from).toBeUndefined();
    expect(loadConfig({ DATABASE_URL: 'postgresql://x/y', SMTP_FROM: '' }).smtp.from).toBeUndefined();
    expect(loadConfig({ DATABASE_URL: 'postgresql://x/y', SMTP_FROM: 'Ops <ops@acme.test>' }).smtp.from).toBe('Ops <ops@acme.test>');
  });
});
