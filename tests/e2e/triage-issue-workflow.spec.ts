import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

/**
 * Issue workflow (ADR 0043): merge two issues that are the same bug from the list, resolve in the next release, and
 * ignore until it happens again. Specs run alphabetically; onboarding.spec.ts runs first.
 */
const EMAIL = 'e2e@example.com';
const PASSWORD = 'a very long e2e passphrase';

test('merge issues, resolve in next release, ignore until it happens 10 more times', async ({ page }) => {
  test.setTimeout(60_000);
  const request = page.request;
  const auth = await request.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD }, headers: { 'x-forwarded-for': '198.51.100.42' } });
  expect(auth.ok(), await auth.text()).toBe(true);
  const headers = { 'x-csrf-token': (await auth.json()).csrfToken as string };
  const orgId = (await (await request.get('/api/v1/auth/me')).json()).organizations[0].id as string;
  const project = (await (await request.post(`/api/v1/organizations/${orgId}/projects`, { headers, data: { name: `Workflow ${randomUUID().slice(0, 6)}` } })).json()).data;
  const key = await (await request.post(`/api/v1/organizations/${orgId}/api-keys`, { headers, data: { name: 'srv', type: 'SERVER_INGEST', projectId: project.id } })).json();
  // The same bug thrown from two call sites: grouped apart by their stack traces.
  const error = (fn: string, release = '2.0.0') => ({
    event_type: 'ERROR',
    event_id: randomUUID(),
    timestamp: new Date().toISOString(),
    release,
    data: { exceptions: [{ type: 'CartTotalError', value: 'total is undefined', stacktrace: { frames: [{ filename: 'src/cart.ts', function: fn, lineno: 7, in_app: true }] } }] },
  });
  const send = async (events: unknown[]) => {
    const r = await request.post('/api/v1/ingest/errors', { headers: { authorization: `Bearer ${key.token}` }, data: { events } });
    expect(r.status()).toBe(202);
  };
  await send([error('renderCart'), error('renderCart'), error('renderMiniCart')]);

  await page.goto(`/issues?project=${project.id}`);
  const rows = page.getByRole('link', { name: /CartTotalError/ });
  await expect(async () => {
    await page.reload();
    await expect(rows).toHaveCount(2, { timeout: 1000 });
  }).toPass({ timeout: 15_000 });

  // Select both and merge, keeping the one with more events (the default).
  for (const cb of await page.getByRole('checkbox', { name: 'Select CartTotalError' }).all()) await cb.click();
  await expect(page.getByTestId('issue-selection')).toContainText('2 selected');
  await page.getByRole('button', { name: 'Merge…' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Merge 2 issues' })).toBeVisible();
  await expect(dialog.getByRole('radio').first()).toBeChecked();
  await expect(dialog.locator('label').first()).toContainText('renderCart'); // 2 events
  await page.screenshot({ path: 'test-results/merge-issues.png' });
  await dialog.getByRole('button', { name: 'Merge', exact: true }).click();
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+$/);
  await expect(page.getByText('Merged').first()).toBeVisible();
  const issueUrl = page.url();
  // One issue left, with all three events.
  await page.goto(`/issues?project=${project.id}`);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('3');

  // Resolve in the next release: an event from 2.0.0 leaves it resolved.
  await page.goto(issueUrl);
  await page.getByRole('button', { name: 'More ways to resolve' }).click();
  await page.getByRole('menuitem', { name: /Resolve in next release/ }).click();
  await expect(page.getByTestId('issue-status')).toHaveText('Resolved in next release (after 2.0.0)');
  await send([error('renderMiniCart', '2.0.0')]);
  await page.waitForTimeout(1500);
  await page.reload();
  await expect(page.getByTestId('issue-status')).toHaveText('Resolved in next release (after 2.0.0)');
  // …and 2.1.0 brings it back.
  await send([error('renderCart', '2.1.0')]);
  await expect(async () => {
    await page.reload();
    await expect(page.getByTestId('issue-status')).toHaveText('unresolved', { timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(page.getByText('Regressed').first()).toBeVisible();

  // Ignore until it happens 10 more times.
  await page.getByRole('button', { name: /Ignore/ }).click();
  await page.getByRole('menuitem', { name: '10 more times' }).click();
  await expect(page.getByTestId('issue-status')).toHaveText('Ignored for 10 more events');
  await page.screenshot({ path: 'test-results/issue-ignored.png' });
  await page.getByRole('button', { name: 'Reopen' }).click();
  await expect(page.getByTestId('issue-status')).toHaveText('unresolved');
});

test('ownership rule from project settings assigns new issues (ADR 0044)', async ({ page }) => {
  const request = page.request;
  const auth = await request.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD }, headers: { 'x-forwarded-for': '198.51.100.43' } });
  expect(auth.ok()).toBe(true);
  const headers = { 'x-csrf-token': (await auth.json()).csrfToken as string };
  const orgId = (await (await request.get('/api/v1/auth/me')).json()).organizations[0].id as string;
  const project = (await (await request.post(`/api/v1/organizations/${orgId}/projects`, { headers, data: { name: `Owners ${randomUUID().slice(0, 6)}` } })).json()).data;
  const key = await (await request.post(`/api/v1/organizations/${orgId}/api-keys`, { headers, data: { name: 'srv', type: 'SERVER_INGEST', projectId: project.id } })).json();

  await page.goto(`/projects/${project.id}`);
  await page.getByRole('tab', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Add rule' }).click();
  await page.getByLabel('Rule 1: pattern').fill('src/payments/**');
  await page.getByLabel('Rule 1: assign to').click();
  await page.getByRole('option', { name: 'E2E Admin' }).click();
  await page.getByRole('button', { name: 'Save rules' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved. Applies to new issues.');
  await page.screenshot({ path: 'test-results/issue-owners.png' });

  const error = (file: string, type: string) => ({
    event_type: 'ERROR',
    event_id: randomUUID(),
    timestamp: new Date().toISOString(),
    data: { exceptions: [{ type, value: 'x', stacktrace: { frames: [{ filename: `/srv/app/${file}`, function: 'run', lineno: 3, in_app: true }] } }] },
  });
  const res = await request.post('/api/v1/ingest/errors', {
    headers: { authorization: `Bearer ${key.token}` },
    data: { events: [error('src/payments/charge.ts', 'ChargeError'), error('src/catalog/list.ts', 'ListError')] },
  });
  expect(res.status()).toBe(202);
  await page.goto(`/issues?project=${project.id}`);
  const charge = page.getByRole('link', { name: /ChargeError/ });
  await expect(async () => {
    await page.reload();
    await expect(charge).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(charge).toContainText('E2E Admin');
  await expect(page.getByRole('link', { name: /ListError/ })).toContainText('—');

  // Search matches part of a word.
  await page.getByLabel('Search issues').fill('Charg');
  await expect(page.getByRole('link', { name: /ListError/ })).toHaveCount(0);
  await expect(charge).toBeVisible();
  await page.getByLabel('Search issues').fill('');
  await expect(page.getByRole('link', { name: /ListError/ })).toBeVisible();

  // Select every issue shown and resolve them in one go.
  await page.getByRole('checkbox', { name: 'Select all issues shown' }).click();
  await expect(page.getByTestId('issue-selection')).toContainText('2 selected');
  await page.screenshot({ path: 'test-results/issues-bulk.png' });
  await page.getByTestId('issue-selection').getByRole('button', { name: 'Resolve' }).click();
  await expect(page.getByTestId('bulk-notice')).toHaveText('2 issues updated.');
  await expect(page.getByText('No issues match.')).toBeVisible();
  await page.getByRole('tab', { name: 'Resolved', exact: true }).click();
  await expect(page.getByRole('link', { name: /Error/ })).toHaveCount(2);
});
