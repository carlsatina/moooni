import { expect, test } from '@playwright/test';

/**
 * First-run journey: setup → project → ingestion key → send logs → find them in the explorer.
 * Uses only the public UI and the real ingestion endpoint.
 */
test('first run: setup, create project and key, ingest and search logs', async ({ page, request }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/setup$/);
  await page.getByLabel('Your name').fill('E2E Admin');
  await page.getByLabel('Email').fill('e2e@example.com');
  await page.getByLabel('Password').fill('a very long e2e passphrase');
  await page.getByLabel('Organization name').fill('E2E Org');
  await page.getByRole('button', { name: 'Create administrator' }).click();

  await expect(page).toHaveURL(/\/projects$/);
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByLabel('Name').fill('Storefront');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('heading', { name: 'Storefront' })).toBeVisible();

  await page.getByRole('tab', { name: 'Ingestion keys' }).click();
  await page.getByRole('button', { name: 'New key' }).click();
  await page.getByLabel('Name').fill('backend');
  await page.getByRole('button', { name: 'Create key' }).click();
  const token = (await page.getByRole('dialog').locator('code').first().textContent())!.trim();
  expect(token).toMatch(/^mk_srv_/);
  // Everything stays inside the dialog: the long test command scrolls within its box instead of widening the dialog.
  const dialog = page.getByRole('dialog');
  const box = (await dialog.boundingBox())!;
  for (const el of [dialog.locator('pre'), dialog.getByRole('button', { name: 'Copy command' }), dialog.getByRole('button', { name: 'Done' })]) {
    const b = (await el.boundingBox())!;
    expect(b.x).toBeGreaterThanOrEqual(box.x);
    expect(b.x + b.width).toBeLessThanOrEqual(box.x + box.width + 0.5);
  }
  await page.screenshot({ path: 'test-results/key-dialog.png' });
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByRole('cell', { name: 'backend' })).toBeVisible();

  const res = await request.post('/api/v1/ingest/logs', {
    headers: { authorization: `Bearer ${token}` },
    data: {
      events: [
        { event_type: 'LOG', severity: 'ERROR', service: 'checkout', trace_id: 'trace-e2e', data: { message: 'card declined by issuer' } },
        { event_type: 'LOG', severity: 'INFO', service: 'catalog', data: { message: 'listing products' } },
      ],
    },
  });
  expect(res.status()).toBe(202);

  await page.getByRole('link', { name: 'View logs' }).click();
  await expect(page).toHaveURL(/\/logs/);
  // The worker writes asynchronously; refresh until the events appear.
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(page.getByText('card declined by issuer')).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(page.getByText('listing products')).toBeVisible();

  await page.getByLabel('Search', { exact: true }).fill('declined');
  await expect(page.getByText('listing products')).toBeHidden();
  await page.getByText('card declined by issuer').click();
  await expect(page.getByRole('button', { name: 'trace-e2e' })).toBeVisible();

  await page.screenshot({ path: 'test-results/logs-page.png', fullPage: true });

  await page.getByRole('link', { name: 'Overview' }).click();
  await expect(page.getByText('Errors (24h)')).toBeVisible();
  await page.getByRole('link', { name: 'System health' }).click();
  await expect(page.getByText('Queue depth')).toBeVisible();
  await page.getByRole('link', { name: 'Audit log' }).click();
  await expect(page.getByText('api_key.created')).toBeVisible();
});

test('rejects anonymous access and wrong passwords', async ({ page }) => {
  await page.goto('/logs');
  await expect(page).toHaveURL(/\/login/);
  await page.getByLabel('Email').fill('e2e@example.com');
  await page.getByLabel('Password').fill('not the right password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toContainText('Invalid email or password');
  await page.getByLabel('Password').fill('a very long e2e passphrase');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/logs/);
});
