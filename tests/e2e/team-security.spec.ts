import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { base32Decode, hotp, totpStep } from '@moooni/shared';

/**
 * Project-scoped access (ADR 0030) and two-factor sign-in (ADR 0029) through the real UI.
 * Uses its own member, so the shared e2e administrator keeps signing in with a password in later specs.
 */
const ADMIN = { email: 'e2e@example.com', password: 'a very long e2e passphrase' };
const PASSWORD = 'member passphrase for e2e';

test('limit a member to one project, then the member turns on two-factor sign-in and uses it', async ({ page }) => {
  const suffix = randomUUID().slice(0, 6);
  const member = { email: `member-${suffix}@example.com`, name: `Member ${suffix}` };

  // Administrator: two projects and a new developer (API), then limit the developer to one project (UI).
  const auth = await page.request.post('/api/v1/auth/login', { data: ADMIN });
  expect(auth.ok()).toBe(true);
  const headers = { 'x-csrf-token': (await auth.json()).csrfToken as string };
  const orgId = (await (await page.request.get('/api/v1/auth/me')).json()).organizations[0].id as string;
  const visible = `Visible ${suffix}`;
  const hidden = `Hidden ${suffix}`;
  for (const name of [visible, hidden]) expect((await page.request.post(`/api/v1/organizations/${orgId}/projects`, { headers, data: { name } })).ok()).toBe(true);
  expect((await page.request.post(`/api/v1/organizations/${orgId}/members`, { headers, data: { ...member, password: PASSWORD, role: 'DEVELOPER' } })).ok()).toBe(true);

  await page.goto('/members');
  const row = page.getByRole('row', { name: new RegExp(member.email) });
  await expect(row).toContainText('All projects');
  await row.getByRole('button', { name: 'Change' }).click();
  await page.getByLabel('All projects, including future ones').click();
  await page.getByLabel(visible).click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(row).toContainText(visible);

  // Member: signs in, sees only the allowed project.
  await page.context().clearCookies();
  await page.goto('/login');
  await page.getByLabel('Email').fill(member.email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).not.toHaveURL(/\/login/);
  await page.goto('/projects');
  await expect(page.getByText(visible)).toBeVisible();
  await expect(page.getByText(hidden)).toHaveCount(0);

  // Turns on two-factor sign-in in Settings with the key shown on the page.
  await page.goto('/settings');
  await page.getByRole('button', { name: 'Set up authenticator app' }).click();
  await page.getByLabel('Confirm your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Continue' }).click();
  const key = (await page.locator('section', { hasText: 'Two-factor sign-in' }).locator('code').innerText()).replace(/\s/g, '');
  const code = (offset: number) => hotp(base32Decode(key), totpStep(Date.now()) + offset);
  await page.getByLabel('Code from the app').fill(code(0));
  await page.getByRole('button', { name: 'Turn on' }).click();
  await expect(page.getByText('Save these recovery codes')).toBeVisible();
  const recovery = (await page.locator('pre').innerText()).trim().split('\n');
  expect(recovery).toHaveLength(10);
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByText('Recovery codes left: 10')).toBeVisible();

  // Next sign-in asks for a code after the password.
  await page.context().clearCookies();
  await page.goto('/login');
  await page.getByLabel('Email').fill(member.email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByLabel('Authentication code').fill(code(1));
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page).not.toHaveURL(/\/login/);
  await page.goto('/settings');
  await expect(page.getByText(member.email)).toBeVisible();
});
