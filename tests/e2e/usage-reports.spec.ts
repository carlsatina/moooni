import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

/** Monthly usage reports (ADR 0032): organization report in Settings, platform report on the Admin page, CSV downloads. */
const ADMIN = { email: 'e2e@example.com', password: 'a very long e2e passphrase' };

test('organization and platform usage reports, downloaded as CSV', async ({ page }) => {
  expect((await page.request.post('/api/v1/auth/login', { data: ADMIN })).ok()).toBe(true);
  // Earlier specs ingested events this month.
  await page.goto('/settings');
  const report = page.getByRole('table', { name: 'Usage by project' });
  await expect(report).toBeVisible();
  await expect(report.locator('tfoot')).toContainText('Total');
  const orgDownload = page.waitForEvent('download');
  await page.locator('section', { hasText: 'Monthly report' }).getByRole('link', { name: 'CSV' }).click();
  const orgCsv = readFileSync(await (await orgDownload).path(), 'utf8');
  expect(orgCsv.split('\r\n')[0]).toBe('day,project_id,project_name,event_type,events');
  expect(orgCsv.split('\r\n').length).toBeGreaterThan(2);

  await page.goto('/admin');
  const orgs = page.getByRole('table', { name: 'Usage by organization' });
  await expect(orgs.locator('tbody tr').first()).toBeVisible();
  await expect(page.getByText('Off. Set BILLING_WEBHOOK_URL')).toBeVisible();
  const platformDownload = page.waitForEvent('download');
  await page.locator('section', { hasText: 'Usage by organization' }).getByRole('link', { name: 'CSV' }).click();
  const d = await platformDownload;
  expect(d.suggestedFilename()).toMatch(/^usage-\d{4}-\d{2}\.csv$/);
  expect(readFileSync(await d.path(), 'utf8')).toMatch(/^organization_id,organization,slug,events,/);
});
