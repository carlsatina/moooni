import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MailMessage } from '@moooni/notifications';
import { PASSWORD, call, createCtx, createProject, login, setupAdmin, type Ctx, type Session } from './helpers.ts';

/** Invitations and password reset by e-mail (ADR 0037). */
let ctx: Ctx;
let noMail: Ctx;
let admin: Session;
/** A fresh address per test: the per-address reset limit lives in the process. */
let adminEmail = '';
let n = 0;
const sent: MailMessage[] = [];
const mailer = { send: async (m: MailMessage) => void sent.push(m) };

beforeAll(async () => {
  ctx = await createCtx({ PUBLIC_URL: 'https://moooni.example.com' }, { mailer });
  noMail = await createCtx({ PUBLIC_URL: 'https://moooni.example.com' }, { mailer: null });
});
afterAll(async () => {
  await ctx.close();
  await noMail.close();
});
beforeEach(async () => {
  await ctx.reset();
  sent.length = 0;
  adminEmail = `admin${++n}@example.com`;
  admin = await setupAdmin(ctx, adminEmail);
});

let ip = 0;
/** Public request from its own address, so per-address limits do not interfere between steps. */
const pub = (c: Ctx, method: 'GET' | 'POST', url: string, payload?: object, remoteAddress = `198.51.100.${++ip % 250}`) =>
  c.app.inject({ method, url, remoteAddress, ...(payload ? { payload } : {}) });
const invite = (body: object, s = admin, c = ctx) => call(c, s, 'POST', `/api/v1/organizations/${s.orgId}/invitations`, body);
const linkIn = (m: MailMessage, path: string) => {
  const url = new RegExp(`https://moooni\\.example\\.com/${path}/([A-Za-z0-9_-]{43})`).exec(m.text);
  expect(url, m.text).not.toBeNull();
  expect(m.html).toContain(url![0]);
  return url![1]!;
};
const waitForMail = async (n: number) => {
  for (let i = 0; i < 100 && sent.length < n; i++) await new Promise((r) => setTimeout(r, 20));
  return sent;
};

describe('invitations', () => {
  it('e-mails a link that creates the account, signs it in and applies role and projects', async () => {
    const shopA = await createProject(ctx, admin, admin.orgId, 'Shop A');
    await createProject(ctx, admin, admin.orgId, 'Shop B');
    const r = await invite({ email: 'New.Dev@Acme.test', role: 'DEVELOPER', projectIds: [shopA] });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ emailSent: true, data: { email: 'new.dev@acme.test', role: 'DEVELOPER', projectIds: [shopA], invitedBy: 'Admin', expired: false } });
    expect(r.json().inviteUrl).toBeUndefined(); // the link only travels by e-mail
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'new.dev@acme.test', subject: 'Admin invited you to Acme on Moooni' });
    const token = linkIn(sent[0]!, 'invite');
    expect(await ctx.s.prisma.invitation.count({ where: { tokenHash: token } })).toBe(0); // only the hash is stored

    const info = await pub(ctx, 'GET', `/api/v1/auth/invitations/${token}`);
    expect(info.json()).toMatchObject({ organizationName: 'Acme', email: 'new.dev@acme.test', role: 'DEVELOPER', invitedBy: 'Admin', accountExists: false, passwordAllowed: true });

    expect((await pub(ctx, 'POST', `/api/v1/auth/invitations/${token}/accept`, { name: 'New Dev', password: 'short' })).statusCode).toBe(400);
    const acc = await pub(ctx, 'POST', `/api/v1/auth/invitations/${token}/accept`, { name: 'New Dev', password: PASSWORD });
    expect(acc.statusCode, acc.body).toBe(200);
    expect(acc.json()).toMatchObject({ organizationId: admin.orgId, needsSignIn: false, me: { user: { email: 'new.dev@acme.test', name: 'New Dev' } } });
    expect(acc.cookies.find((c) => c.name === 'moooni_session')).toBeTruthy();

    const dev = await login(ctx, 'new.dev@acme.test');
    const members = (await call(ctx, admin, 'GET', `/api/v1/organizations/${admin.orgId}/members`)).json().data;
    expect(members.find((m: { userId: string }) => m.userId === dev.userId)).toMatchObject({ role: 'DEVELOPER', projectIds: [shopA] });
    expect((await call(ctx, admin, 'GET', `/api/v1/organizations/${admin.orgId}/invitations`)).json().data).toEqual([]);
    // Single use.
    expect((await pub(ctx, 'POST', `/api/v1/auth/invitations/${token}/accept`, { name: 'Again', password: PASSWORD })).statusCode).toBe(404);
    const actions = (await call(ctx, admin, 'GET', `/api/v1/organizations/${admin.orgId}/audit-logs`)).json().data.map((a: { action: string }) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['member.invited', 'member.joined']));
  });

  it('lets an existing account join without a new password; it signs in as usual (two-factor stays in force)', async () => {
    const other = await setupOtherOrgUser();
    const r = await invite({ email: 'pat@other.test', role: 'VIEWER' });
    const token = linkIn(sent[0]!, 'invite');
    expect(r.json().data.projectIds).toBeNull();
    expect((await pub(ctx, 'GET', `/api/v1/auth/invitations/${token}`)).json()).toMatchObject({ accountExists: true });
    const acc = await pub(ctx, 'POST', `/api/v1/auth/invitations/${token}/accept`, { password: 'ignored-for-existing-accounts' });
    expect(acc.json()).toEqual({ organizationId: admin.orgId, needsSignIn: true });
    expect(acc.cookies.find((c) => c.name === 'moooni_session')).toBeUndefined();
    const pat = await login(ctx, 'pat@other.test');
    expect(pat.userId).toBe(other);
    const orgs = (await call(ctx, pat, 'GET', '/api/v1/auth/me')).json().organizations.map((o: { name: string }) => o.name).sort();
    expect(orgs).toEqual(['Acme', 'Other']);
  });

  it('works without SMTP: the admin gets the link to pass on', async () => {
    await noMail.reset();
    const a = await setupAdmin(noMail);
    const r = await invite({ email: 'x@acme.test', role: 'VIEWER' }, a, noMail);
    expect(r.json()).toMatchObject({ emailSent: false });
    expect(r.json().inviteUrl).toMatch(/^https:\/\/moooni\.example\.com\/invite\/[A-Za-z0-9_-]{43}$/);
    expect((await pub(noMail, 'GET', '/api/v1/auth/providers')).json().passwordReset).toBe(false);
    expect((await pub(ctx, 'GET', '/api/v1/auth/providers')).json().passwordReset).toBe(true);
  });

  it('enforces who may invite whom, and expiry, resend and revoke', async () => {
    await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/members`, { email: 'dev@acme.test', name: 'Dev', password: PASSWORD, role: 'DEVELOPER' });
    await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/members`, { email: 'boss@acme.test', name: 'Boss', password: PASSWORD, role: 'ADMIN' });
    const dev = await login(ctx, 'dev@acme.test');
    const boss = await login(ctx, 'boss@acme.test');
    expect((await invite({ email: 'a@acme.test', role: 'VIEWER' }, dev)).statusCode).toBe(403);
    expect((await invite({ email: 'a@acme.test', role: 'ORGANIZATION_OWNER' }, boss)).statusCode).toBe(403);
    expect((await invite({ email: 'dev@acme.test', role: 'VIEWER' })).statusCode).toBe(409);
    expect((await invite({ email: 'a@acme.test', role: 'ADMIN', projectIds: [] })).statusCode).toBe(400);
    expect((await call(ctx, dev, 'GET', `/api/v1/organizations/${admin.orgId}/invitations`)).statusCode).toBe(403);

    const first = await invite({ email: 'a@acme.test', role: 'VIEWER' });
    const t1 = linkIn(sent[0]!, 'invite');
    const id = first.json().data.id;
    const re = await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/invitations/${id}/resend`);
    expect(re.statusCode, re.body).toBe(200);
    const t2 = linkIn(sent[1]!, 'invite');
    expect((await pub(ctx, 'GET', `/api/v1/auth/invitations/${t1}`)).statusCode).toBe(404); // replaced
    expect((await pub(ctx, 'GET', `/api/v1/auth/invitations/${t2}`)).statusCode).toBe(200);
    // Inviting the same address again replaces the invitation rather than adding one.
    await invite({ email: 'A@acme.test', role: 'OPERATOR' });
    const list = (await call(ctx, admin, 'GET', `/api/v1/organizations/${admin.orgId}/invitations`)).json().data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id, role: 'OPERATOR' });
    const t3 = linkIn(sent[2]!, 'invite');

    await ctx.s.prisma.invitation.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await pub(ctx, 'GET', `/api/v1/auth/invitations/${t3}`)).statusCode).toBe(404);
    expect((await call(ctx, admin, 'GET', `/api/v1/organizations/${admin.orgId}/invitations`)).json().data[0].expired).toBe(true);
    expect((await call(ctx, admin, 'DELETE', `/api/v1/organizations/${admin.orgId}/invitations/${id}`)).statusCode).toBe(204);
    expect((await call(ctx, admin, 'GET', `/api/v1/organizations/${admin.orgId}/invitations`)).json().data).toEqual([]);
    for (const bad of ['short', 'x'.repeat(43), '../../etc/passwd'])
      expect((await pub(ctx, 'GET', `/api/v1/auth/invitations/${encodeURIComponent(bad)}`)).statusCode).toBe(404);
  });

  it('escapes names in the e-mail', async () => {
    await call(ctx, admin, 'PATCH', `/api/v1/organizations/${admin.orgId}`, { name: '<img src=x onerror=alert(1)>' });
    await invite({ email: 'b@acme.test', role: 'VIEWER' });
    expect(sent[0]!.html).not.toContain('<img src=x');
    expect(sent[0]!.html).toContain('&#60;img src=x');
  });
});

describe('password reset', () => {
  const request = (email: string, addr?: string) => pub(ctx, 'POST', '/api/v1/auth/password-reset', { email }, addr);

  it('e-mails a one-hour, one-time link; the new password works and every session is signed out', async () => {
    const r = await request(adminEmail.toUpperCase());
    expect(r.statusCode).toBe(202);
    const [mail] = await waitForMail(1);
    expect(mail).toMatchObject({ to: adminEmail, subject: 'Reset your Moooni password' });
    const token = linkIn(mail!, 'reset-password');
    const row = await ctx.s.prisma.passwordReset.findFirstOrThrow();
    expect(row.id).not.toBe(token);
    expect(row.expiresAt.getTime() - Date.now()).toBeGreaterThan(59 * 60_000);
    expect(row.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(3600_000);

    expect((await pub(ctx, 'POST', '/api/v1/auth/password-reset/confirm', { token, password: 'short' })).statusCode).toBe(400);
    const ok = await pub(ctx, 'POST', '/api/v1/auth/password-reset/confirm', { token, password: 'a brand new passphrase' });
    expect(ok.statusCode, ok.body).toBe(204);
    expect((await call(ctx, admin, 'GET', '/api/v1/auth/me')).statusCode).toBe(401); // old session gone
    await expect(login(ctx, adminEmail)).rejects.toThrow('401');
    await login(ctx, adminEmail, 'a brand new passphrase');
    expect((await pub(ctx, 'POST', '/api/v1/auth/password-reset/confirm', { token, password: 'yet another passphrase' })).statusCode).toBe(400);
  });

  it('answers the same for unknown addresses and sends nothing; only the newest link works; at most 3 per hour', async () => {
    expect((await request('nobody@example.com')).statusCode).toBe(202);
    await new Promise((r) => setTimeout(r, 200));
    expect(sent).toHaveLength(0);

    await request(adminEmail);
    await waitForMail(1);
    await request(adminEmail);
    const [m1, m2] = await waitForMail(2);
    const [t1, t2] = [linkIn(m1!, 'reset-password'), linkIn(m2!, 'reset-password')];
    expect((await pub(ctx, 'POST', '/api/v1/auth/password-reset/confirm', { token: t1, password: 'a brand new passphrase' })).statusCode).toBe(400);
    await request(adminEmail);
    await waitForMail(3);
    expect((await request(adminEmail)).statusCode).toBe(202); // 4th within the hour: same answer, no mail
    await new Promise((r) => setTimeout(r, 200));
    expect(sent).toHaveLength(3);
    expect((await pub(ctx, 'POST', '/api/v1/auth/password-reset/confirm', { token: t2, password: 'a brand new passphrase' })).statusCode).toBe(400);
  });

  it('a normal password change cancels an unused reset link', async () => {
    await request(adminEmail);
    const token = linkIn((await waitForMail(1))[0]!, 'reset-password');
    const ch = await call(ctx, admin, 'POST', '/api/v1/auth/change-password', { currentPassword: PASSWORD, newPassword: 'changed the usual way' });
    expect(ch.statusCode, ch.body).toBe(204);
    expect((await pub(ctx, 'POST', '/api/v1/auth/password-reset/confirm', { token, password: 'a brand new passphrase' })).statusCode).toBe(400);
  });

  it('leaves exactly one working link when requests overlap', async () => {
    await Promise.all([request(adminEmail), request(adminEmail)]);
    const mails = await waitForMail(2);
    expect(await ctx.s.prisma.passwordReset.count()).toBe(1);
    const results = [];
    for (const m of mails) results.push((await pub(ctx, 'POST', '/api/v1/auth/password-reset/confirm', { token: linkIn(m, 'reset-password'), password: 'a brand new passphrase' })).statusCode);
    expect(results.sort()).toEqual([204, 400]);
  });

  it('refuses expired links, disabled accounts and too many requests from one address; 409 without SMTP', async () => {
    await call(ctx, admin, 'POST', `/api/v1/organizations/${admin.orgId}/members`, { email: 'gone@acme.test', name: 'Gone', password: PASSWORD, role: 'VIEWER' });
    await ctx.s.prisma.user.update({ where: { email: 'gone@acme.test' }, data: { disabledAt: new Date() } });
    await request('gone@acme.test');
    await new Promise((r) => setTimeout(r, 200));
    expect(sent).toHaveLength(0);

    await request(adminEmail);
    const token = linkIn((await waitForMail(1))[0]!, 'reset-password');
    await ctx.s.prisma.passwordReset.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await pub(ctx, 'POST', '/api/v1/auth/password-reset/confirm', { token, password: 'a brand new passphrase' })).statusCode).toBe(400);

    const codes = [];
    for (let i = 0; i < 7; i++) codes.push((await request(`someone${i}@example.com`, '203.0.113.50')).statusCode);
    expect(codes.slice(0, 5)).toEqual([202, 202, 202, 202, 202]);
    expect(codes.at(-1)).toBe(429);
    expect((await pub(noMail, 'POST', '/api/v1/auth/password-reset', { email: adminEmail })).statusCode).toBe(409);
  });
});

/** A user who belongs to another organization only. */
async function setupOtherOrgUser(): Promise<string> {
  const org = (await call(ctx, admin, 'POST', '/api/v1/organizations', { name: 'Other' })).json().data.id;
  const r = await call(ctx, admin, 'POST', `/api/v1/organizations/${org}/members`, { email: 'pat@other.test', name: 'Pat', password: PASSWORD, role: 'VIEWER' });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().data.userId;
}
