import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

/**
 * Invitations (ADR 0037) through the real UI. The e2e server has no SMTP, so the administrator gets the link to pass
 * on, and the login page offers no "Forgot password?" (it would need e-mail).
 */
const ADMIN = { email: 'e2e@example.com', password: 'a very long e2e passphrase' };

test('invite someone without e-mail: copy the link, they create their account and land signed in', async ({ page }) => {
  const email = `invitee-${randomUUID().slice(0, 6)}@example.com`;
  await page.goto('/login');
  await expect(page.getByRole('link', { name: 'Forgot password?' })).toHaveCount(0);
  await page.getByLabel('Email').fill(ADMIN.email);
  await page.getByLabel('Password').fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).not.toHaveURL(/\/login/);

  await page.goto('/members');
  await page.getByRole('button', { name: 'Invite' }).click();
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Send invitation' }).click();
  await expect(page.getByRole('heading', { name: 'Share this link' })).toBeVisible();
  const link = await page.getByLabel('Invitation link').inputValue();
  expect(link).toMatch(/\/invite\/[A-Za-z0-9_-]{43}$/);
  await page.getByRole('button', { name: 'Done' }).click();
  const pending = page.getByRole('row', { name: new RegExp(email) });
  await expect(pending).toContainText('developer');

  // The invitee, in a fresh browser session.
  await page.context().clearCookies();
  await page.goto(new URL(link).pathname);
  await expect(page.getByRole('heading', { name: /^Join / })).toBeVisible();
  await expect(page.getByText(email)).toBeVisible();
  await page.getByLabel('Your name').fill('Invited Person');
  await page.getByLabel('Choose a password').fill('invitee passphrase for e2e');
  await page.getByRole('button', { name: 'Create account and join' }).click();
  await expect(page).not.toHaveURL(/\/(invite|login)/);
  const me = await (await page.request.get('/api/v1/auth/me')).json();
  expect(me.user).toMatchObject({ email, name: 'Invited Person' });

  // The link was single-use.
  await page.context().clearCookies();
  await page.goto(new URL(link).pathname);
  await expect(page.getByRole('heading', { name: 'This link does not work' })).toBeVisible();
});
