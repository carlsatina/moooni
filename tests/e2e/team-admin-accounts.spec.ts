import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

/** Super administrators: find an account, make it a second super administrator, see it in platform activity, undo. */
const EMAIL = 'e2e@example.com';
const PASSWORD = 'a very long e2e passphrase';
const shot = async (page: import('@playwright/test').Page, name: string) => {
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png`, fullPage: true });
};

test('make and remove a second super administrator', async ({ page }) => {
  const request = page.request;
  const status = await (await request.get('/api/v1/auth/setup-status')).json();
  const auth = status.needsSetup
    ? await request.post('/api/v1/auth/setup', { data: { name: 'E2E Admin', email: EMAIL, password: PASSWORD, organizationName: 'E2E Org' } })
    : await request.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD }, headers: { 'x-forwarded-for': '198.51.100.46' } });
  expect(auth.ok()).toBe(true);
  const headers = { 'x-csrf-token': (await auth.json()).csrfToken as string };
  const orgId = (await (await request.get('/api/v1/auth/me')).json()).organizations[0].id as string;
  const tag = randomUUID().slice(0, 6);
  const email = `ops-${tag}@example.com`;
  const added = await request.post(`/api/v1/organizations/${orgId}/members`, { headers, data: { email, name: `Ops ${tag}`, role: 'ADMIN', password: PASSWORD } });
  expect(added.status()).toBe(201);

  await page.goto('/');
  await page.getByRole('link', { name: 'Accounts' }).click();
  await expect(page).toHaveURL(/\/admin\/accounts$/);
  await page.getByLabel('Search accounts').fill(tag);
  const row = page.getByTestId('admin-user').filter({ hasText: email });
  await expect(page.getByTestId('admin-user')).toHaveCount(1);
  await row.getByRole('button', { name: 'Make super administrator' }).click();
  await expect(page.getByRole('dialog')).toContainText('They have no two-factor authentication yet');
  await page.getByRole('dialog').getByRole('button', { name: 'Make super administrator' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(row).toContainText('Super administrator');
  await expect(row).toContainText('no MFA');
  await expect(page.getByTestId('platform-activity').first()).toHaveText(new RegExp(`Made super administrator\\s*${email}`));
  await shot(page, 'admin-accounts');

  await row.getByRole('button', { name: 'Remove super administrator' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
  await expect(row.getByRole('button', { name: 'Make super administrator' })).toBeVisible();
  await expect(page.getByTestId('platform-activity').first()).toHaveText(new RegExp(`Removed super administrator\\s*${email}`));

  // Branding has its own page now.
  await page.getByRole('link', { name: 'Branding' }).click();
  await expect(page.getByRole('heading', { name: 'Branding', level: 1 })).toBeVisible();
});
