import { expect, test } from '@playwright/test';

/**
 * A super administrator creates a second organization from the sidebar and lands in it; the organization picker
 * switches between them. Runs after the other specs that use the first organization (alphabetical order), and the
 * name sorts after "E2E Org", so `organizations[0]` stays the same for any spec after it.
 */
const EMAIL = 'e2e@example.com';
const PASSWORD = 'a very long e2e passphrase';

test('super administrator creates an organization and switches between organizations', async ({ page }) => {
  const res = await page.request.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD }, headers: { 'x-forwarded-for': '198.51.100.41' } });
  expect(res.ok()).toBe(true);
  await page.goto('/');

  await page.getByRole('button', { name: 'New organization' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'New organization' })).toBeVisible();
  await dialog.getByLabel('Name').fill('Zeta Labs');
  await dialog.getByRole('button', { name: 'Create organization' }).click();
  await expect(dialog).toBeHidden();

  // Now inside the new, empty organization, as its owner.
  await expect(page).toHaveURL(/\/projects$/);
  const picker = page.getByRole('combobox', { name: 'Organization' });
  await expect(picker).toContainText('Zeta Labs');
  await page.screenshot({ path: 'test-results/new-organization.png' });
  const me = await (await page.request.get('/api/v1/auth/me')).json();
  const zeta = me.organizations.find((o: { name: string }) => o.name === 'Zeta Labs');
  expect(zeta).toMatchObject({ role: 'ORGANIZATION_OWNER', analyticsSessions: true });
  const projects = await (await page.request.get(`/api/v1/organizations/${zeta.id}/projects`)).json();
  expect(projects.data).toEqual([]);

  // Switch back.
  await picker.click();
  await page.getByRole('option', { name: 'E2E Org' }).click();
  await expect(picker).toContainText('E2E Org');

  // Also listed on the platform page, with its own button there.
  await page.goto('/admin');
  await expect(page.getByRole('region', { name: 'Organizations' }).getByRole('cell', { name: /Zeta Labs/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New organization' }).first()).toBeVisible();
});
