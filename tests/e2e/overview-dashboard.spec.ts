import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

/**
 * Configurable overview (ADR 0038): add, configure, move and remove cards, save, reload, reset.
 * Specs run alphabetically with one worker; onboarding.spec.ts must run first (it expects a fresh instance).
 */
const EMAIL = 'e2e@example.com';
const PASSWORD = 'a very long e2e passphrase';

test('customize the overview cards and reset them', async ({ page }) => {
  const request = page.request;
  const status = await (await request.get('/api/v1/auth/setup-status')).json();
  const auth = status.needsSetup
    ? await request.post('/api/v1/auth/setup', { data: { name: 'E2E Admin', email: EMAIL, password: PASSWORD, organizationName: 'E2E Org' } })
    : // Own address: the login limit per address and account is shared by every spec that signs in as EMAIL.
      await request.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD }, headers: { 'x-forwarded-for': '198.51.100.38' } });
  expect(auth.ok()).toBe(true);
  const headers = { 'x-csrf-token': (await auth.json()).csrfToken as string };
  const orgId = (await (await request.get('/api/v1/auth/me')).json()).organizations[0].id as string;
  await request.delete(`/api/v1/organizations/${orgId}/dashboard`, { headers }); // a clean start if an earlier run saved one
  const projectName = `Checkout ${randomUUID().slice(0, 6)}`;
  const project = (await (await request.post(`/api/v1/organizations/${orgId}/projects`, { headers, data: { name: projectName } })).json()).data;
  const key = await (await request.post(`/api/v1/organizations/${orgId}/api-keys`, { headers, data: { name: 'srv', type: 'SERVER_INGEST', projectId: project.id } })).json();
  const res = await request.post('/api/v1/ingest/errors', {
    headers: { authorization: `Bearer ${key.token}` },
    data: {
      events: [
        {
          event_type: 'ERROR',
          event_id: randomUUID(),
          timestamp: new Date().toISOString(),
          data: { exceptions: [{ type: 'CartError', value: 'empty cart', stacktrace: { frames: [{ filename: 'src/cart.ts', function: 'checkout', lineno: 3, in_app: true }] } }] },
        },
      ],
    },
  });
  expect(res.status()).toBe(202);

  // Default layout.
  await page.goto('/');
  const card = (name: string) => page.getByRole('region', { name, exact: true });
  await expect(card('Organization summary')).toBeVisible();
  await expect(card('Visitors')).toBeVisible();
  const defaultCount = await page.getByTestId('dashboard-card').count();

  // Remove one, add one and point it at the new project.
  await page.getByRole('button', { name: 'Customize' }).click();
  await page.getByRole('button', { name: 'Remove Visitors' }).click();
  await expect(card('Visitors')).toHaveCount(0);
  await page.getByRole('button', { name: 'Add card' }).click();
  await page.getByRole('button', { name: /^Top issues/ }).click();
  const added = page.getByTestId('dashboard-card').last();
  await added.getByRole('button', { name: 'Configure Top issues' }).click();
  await page.getByLabel('Title (optional)').fill('Checkout issues');
  await page.getByLabel('Project').click();
  await page.getByRole('option', { name: projectName }).click();
  await page.getByLabel('Size').click();
  await page.getByRole('option', { name: 'Wide' }).click();
  await page.getByRole('button', { name: 'Apply' }).click();
  // Move it to the front.
  for (let i = 0; i < defaultCount; i++) {
    const earlier = page.getByRole('button', { name: 'Move Checkout issues earlier' });
    if (await earlier.isDisabled()) break;
    await earlier.click();
  }
  await expect(page.getByTestId('dashboard-card').first()).toHaveAttribute('aria-label', 'Checkout issues');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('button', { name: 'Customize' })).toBeVisible();

  // Saved: survives a reload, shows the project's data.
  await expect(async () => {
    await page.reload();
    await expect(card('Checkout issues').getByText('CartError', { exact: false })).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(card('Checkout issues').getByText(projectName)).toBeVisible();
  await expect(card('Visitors')).toHaveCount(0);
  await expect(page.getByTestId('dashboard-card').first()).toHaveAttribute('aria-label', 'Checkout issues');
  await page.screenshot({ path: 'test-results/overview-custom.png', fullPage: true });

  // Cancel discards edits.
  await page.getByRole('button', { name: 'Customize' }).click();
  await page.getByRole('button', { name: 'Remove Checkout issues' }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(card('Checkout issues')).toBeVisible();

  // Reset to the default.
  await page.getByRole('button', { name: 'Customize' }).click();
  await page.getByRole('button', { name: 'Reset to default' }).click();
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  await expect(card('Visitors')).toBeVisible();
  await expect(card('Checkout issues')).toHaveCount(0);
  await expect(page.getByTestId('dashboard-card')).toHaveCount(defaultCount);
});
