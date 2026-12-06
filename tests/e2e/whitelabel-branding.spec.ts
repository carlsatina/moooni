import { expect, test } from '@playwright/test';

/** White-label branding (ADR 0031) through the Admin page. Runs last and restores the defaults: branding is installation-wide. */
const ADMIN = { email: 'e2e@example.com', password: 'a very long e2e passphrase' };
/** A real 1×1 PNG, so the browser renders it. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

test('a super administrator rebrands the installation; the login page shows it', async ({ page }) => {
  const auth = await page.request.post('/api/v1/auth/login', { data: ADMIN });
  expect(auth.ok()).toBe(true);
  try {
    await page.goto('/admin/branding');
    const section = page.locator('section', { hasText: 'Branding' });
    await section.getByLabel('Product name').fill('Acme Watch');
    await section.getByLabel('Primary color', { exact: true }).fill('#0f766e');
    await section.getByLabel('Login page message').fill('Use your Acme account.');
    await section.getByRole('button', { name: 'Save branding' }).click();
    await expect(section.getByRole('status')).toHaveText('Saved');
    await expect(page).toHaveTitle('Acme Watch');
    await expect(page.locator('aside')).toContainText('Acme Watch');

    await section.getByLabel('Logo').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: PNG });
    await expect(section.getByRole('img', { name: 'Current logo' })).toHaveAttribute('src', /\/api\/v1\/branding\/assets\/logo\?v=/);

    // Signed out: the login page carries the brand, colors included, from the first paint.
    await page.context().clearCookies();
    await page.goto('/login');
    await expect(page).toHaveTitle('Acme Watch');
    await expect(page.getByText('Use your Acme account.')).toBeVisible();
    await expect(page.locator('img[src*="/api/v1/branding/assets/logo"]')).toBeVisible();
    const primary = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--primary').trim());
    expect(primary).toBe('#0f766e');
  } finally {
    const again = await page.request.post('/api/v1/auth/login', { data: ADMIN });
    const h = { 'x-csrf-token': (await again.json()).csrfToken as string };
    await page.request.put('/api/v1/admin/branding', { headers: h, data: { productName: 'Moooni' } });
    await page.request.delete('/api/v1/admin/branding/assets/logo', { headers: h });
  }
});
