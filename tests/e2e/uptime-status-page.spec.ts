import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

/**
 * Public status page (ADR 0045): an administrator sets one up from Uptime → Status page with two of three checks
 * (one renamed), publishes it, posts a notice and resolves it; a visitor without an account sees it at /status/<slug>.
 */
const EMAIL = 'e2e@example.com';
const PASSWORD = 'a very long e2e passphrase';
const shot = async (page: import('@playwright/test').Page, name: string) => {
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png`, fullPage: true });
};

test('set up, publish and update a public status page', async ({ page, browser }) => {
  test.setTimeout(90_000);
  const request = page.request;
  const status = await (await request.get('/api/v1/auth/setup-status')).json();
  const auth = status.needsSetup
    ? await request.post('/api/v1/auth/setup', { data: { name: 'E2E Admin', email: EMAIL, password: PASSWORD, organizationName: 'E2E Org' } })
    : await request.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD }, headers: { 'x-forwarded-for': '198.51.100.44' } });
  expect(auth.ok()).toBe(true);
  const headers = { 'x-csrf-token': (await auth.json()).csrfToken as string };
  const orgId = (await (await request.get('/api/v1/auth/me')).json()).organizations[0].id as string;
  const suffix = randomUUID().slice(0, 6);
  const project = (await (await request.post(`/api/v1/organizations/${orgId}/projects`, { headers, data: { name: `Status ${suffix}` } })).json()).data;
  // Disabled checks: the page must not depend on the checker reaching anything.
  for (const name of ['API (db-7)', 'Website', 'Internal batch'])
    expect((await request.post(`/api/v1/projects/${project.id}/monitors`, { headers, data: { name, enabled: false, check: { kind: 'http', url: `http://127.0.0.1:9/${name.length}` } } })).status()).toBe(201);

  await page.goto(`/uptime?project=${project.id}`);
  await page.getByRole('tab', { name: 'Status page' }).click();
  const slug = `acme-${suffix}`;
  await page.getByLabel('Address').fill(slug);
  await page.getByLabel('Title').fill('Acme status');
  await page.getByLabel('Description (optional)').fill('Live status of Acme services.');
  await page.getByRole('checkbox', { name: 'Show API (db-7)' }).click();
  await page.getByLabel('Public name for API (db-7)').fill('API');
  await page.getByRole('checkbox', { name: 'Show Website' }).click();
  // Website to the top.
  const up = page.getByRole('button', { name: 'Move Website up' });
  while (await up.isEnabled()) await up.click();
  await expect(page.getByTestId('status-component').first()).toContainText('Website');
  await page.getByRole('checkbox', { name: 'Published' }).click();
  await page.getByRole('button', { name: 'Create status page' }).click();
  await expect(page.getByRole('status')).toContainText('Saved');
  await expect(page.getByRole('link', { name: 'Open' })).toHaveAttribute('href', new RegExp(`/status/${slug}$`));

  // Post a notice affecting the API.
  await page.getByRole('button', { name: 'Post notice' }).click();
  await page.getByLabel('Title').last().fill('API errors');
  await page.getByLabel('Message').fill('Some requests fail. We are investigating.');
  await page.getByRole('combobox', { name: 'Impact' }).click();
  await page.getByRole('option', { name: 'Major: partial outage' }).click();
  await page.getByRole('checkbox', { name: 'Affects API' }).click();
  await page.getByRole('button', { name: 'Post', exact: true }).click();
  await expect(page.getByTestId('status-notice')).toContainText('API errors');
  await shot(page, 'status-page-manager');

  // A visitor without an account.
  const visitor = await browser.newContext();
  const pub = await visitor.newPage();
  await pub.goto(`/status/${slug}`);
  await expect(pub.getByRole('heading', { name: 'Acme status' })).toBeVisible();
  await expect(pub).toHaveURL(new RegExp(`/status/${slug}$`)); // no redirect to the sign-in page
  await expect(pub.getByTestId('overall-status')).toHaveText('Partial outage');
  await expect(pub.getByTestId('component')).toHaveCount(2);
  await expect(pub.getByTestId('component').nth(0)).toContainText('Website');
  await expect(pub.getByTestId('component').nth(0)).toContainText('No data');
  await expect(pub.getByTestId('component').nth(1)).toContainText('API');
  await expect(pub.getByTestId('component').nth(1)).toContainText('Partial outage');
  await expect(pub.getByTestId('active-notice')).toContainText('Some requests fail. We are investigating.');
  await expect(pub.getByRole('img', { name: 'API: daily uptime over the last 90 days' })).toBeVisible();
  const text = await pub.locator('body').innerText();
  for (const hidden of ['db-7', 'Internal batch', '127.0.0.1']) expect(text).not.toContain(hidden);
  await shot(pub, 'status-page-public');

  // Resolve the notice: it moves to past incidents (the page is cached up to 30 s, so reload until it shows).
  await page.getByRole('button', { name: 'Update' }).click();
  await page.getByRole('combobox', { name: 'New status' }).click();
  await page.getByRole('option', { name: 'Resolved' }).click();
  await page.getByLabel('Message').fill('Fixed by a rollback.');
  await page.getByRole('button', { name: 'Post update' }).click();
  await expect(page.getByTestId('status-notice')).toContainText('Fixed by a rollback.');
  await expect(async () => {
    await pub.reload();
    await expect(pub.getByTestId('overall-status')).toHaveText('All systems operational', { timeout: 1000 });
  }).toPass({ timeout: 10_000 });
  await expect(pub.getByTestId('past-notice')).toContainText('API errors');

  // Unpublished: the address answers like one that never existed.
  await page.getByRole('checkbox', { name: 'Published' }).click();
  await page.getByRole('button', { name: 'Save status page' }).click();
  await expect(page.getByRole('status')).toContainText('Saved');
  await pub.reload();
  await expect(pub.getByRole('heading', { name: 'Status page not found' })).toBeVisible();
  await visitor.close();
});
