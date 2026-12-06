import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

/**
 * Overview dashboards (ADR 0038, 0039): an administrator customizes the organization default (add, configure, drag,
 * remove), creates, renames and deletes a personal dashboard; a viewer sees the default and saves a copy of their own.
 * Specs run alphabetically with one worker; onboarding.spec.ts must run first (it expects a fresh instance).
 */
const EMAIL = 'e2e@example.com';
const PASSWORD = 'a very long e2e passphrase';

const card = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const cards = (page: Page) => page.getByTestId('dashboard-card');

test('organization default, personal dashboards and a viewer’s copy', async ({ page, browser }) => {
  test.setTimeout(90_000);
  const request = page.request;
  const status = await (await request.get('/api/v1/auth/setup-status')).json();
  const auth = status.needsSetup
    ? await request.post('/api/v1/auth/setup', { data: { name: 'E2E Admin', email: EMAIL, password: PASSWORD, organizationName: 'E2E Org' } })
    : // Own address: the login limit per address and account is shared by every spec that signs in as EMAIL.
      await request.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD }, headers: { 'x-forwarded-for': '198.51.100.38' } });
  expect(auth.ok()).toBe(true);
  const headers = { 'x-csrf-token': (await auth.json()).csrfToken as string };
  const orgId = (await (await request.get('/api/v1/auth/me')).json()).organizations[0].id as string;
  await request.delete(`/api/v1/organizations/${orgId}/default-dashboard`, { headers }); // clean start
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
  const viewerEmail = `viewer-${randomUUID().slice(0, 6)}@example.com`;
  const member = await request.post(`/api/v1/organizations/${orgId}/members`, { headers, data: { email: viewerEmail, name: 'Viewer', password: PASSWORD, role: 'VIEWER' } });
  expect(member.ok(), await member.text()).toBe(true);

  // ---- The administrator edits the organization default ----
  await page.goto('/');
  await expect(page.getByRole('tab', { name: 'Default', selected: true })).toBeVisible();
  await expect(card(page, 'Visitors')).toBeVisible();
  const builtinCount = await cards(page).count();
  await page.getByRole('button', { name: 'Customize' }).click();
  await expect(page.getByText("You are editing the organization's default dashboard")).toBeVisible();
  await page.getByRole('button', { name: 'Remove Visitors' }).click();
  await page.getByRole('button', { name: 'Add card' }).click();
  await page.getByRole('button', { name: /^Top issues/ }).click();
  await cards(page).last().getByRole('button', { name: 'Configure Top issues' }).click();
  await page.getByLabel('Title (optional)').fill('Checkout issues');
  await page.getByLabel('Project').click();
  await page.getByRole('option', { name: projectName }).click();
  await page.getByLabel('Size').click();
  await page.getByRole('option', { name: 'Wide' }).click();
  await page.getByRole('button', { name: 'Apply' }).click();
  // Drag it onto the first card: it takes the first place. Both stay on screen, so the drag does not scroll mid-way.
  await page.setViewportSize({ width: 1280, height: 2200 });
  await card(page, 'Checkout issues').dragTo(cards(page).first());
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(cards(page).first()).toHaveAttribute('aria-label', 'Checkout issues');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('button', { name: 'Customize' })).toBeVisible();

  await expect(async () => {
    await page.reload();
    await expect(card(page, 'Checkout issues').getByText('CartError', { exact: false })).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(cards(page).first()).toHaveAttribute('aria-label', 'Checkout issues');
  await expect(card(page, 'Visitors')).toHaveCount(0);
  const auditActions = (await (await request.get(`/api/v1/organizations/${orgId}/audit-logs`)).json()).data.map((a: { action: string }) => a.action);
  expect(auditActions).toContain('dashboard.default_updated');

  // ---- A personal dashboard: create (copy of the default), edit, rename, delete ----
  await page.getByRole('button', { name: 'New dashboard' }).click();
  await page.getByRole('textbox', { name: 'Name' }).fill('On call');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('tab', { name: 'On call', selected: true })).toBeVisible();
  await expect(page).toHaveURL(/dashboard=/);
  await page.getByRole('button', { name: 'Remove Organization summary' }).click(); // opened in edit mode
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(card(page, 'Organization summary')).toHaveCount(0);
  await page.getByRole('tab', { name: 'Default' }).click();
  await expect(card(page, 'Organization summary')).toBeVisible(); // the default is untouched
  await page.getByRole('tab', { name: 'On call' }).click();
  await page.reload();
  await expect(page.getByRole('tab', { name: 'On call', selected: true })).toBeVisible();
  await expect(card(page, 'Organization summary')).toHaveCount(0);
  await page.getByRole('button', { name: 'Rename' }).click();
  await page.getByRole('textbox', { name: 'Name' }).fill('Night shift');
  await page.getByRole('button', { name: 'Rename' }).last().click();
  await expect(page.getByRole('tab', { name: 'Night shift' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.screenshot({ path: 'test-results/overview-dashboards.png', fullPage: true });
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).last().click();
  await expect(page.getByRole('tab', { name: 'Night shift' })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Default', selected: true })).toBeVisible();

  // ---- A viewer sees the default and keeps changes as a dashboard of their own ----
  const viewerCtx = await browser.newContext();
  const viewer = await viewerCtx.newPage();
  const vLogin = await viewer.request.post('/api/v1/auth/login', { data: { email: viewerEmail, password: PASSWORD } });
  expect(vLogin.ok()).toBe(true);
  await viewer.goto('/');
  await expect(card(viewer, 'Checkout issues')).toBeVisible();
  await expect(card(viewer, 'Visitors')).toHaveCount(0);
  await viewer.getByRole('button', { name: 'Customize' }).click();
  await expect(viewer.getByText('The default is chosen by your administrators')).toBeVisible();
  await viewer.getByRole('button', { name: 'Remove Checkout issues' }).click();
  await viewer.getByRole('button', { name: 'Save as my dashboard' }).click();
  await viewer.getByRole('textbox', { name: 'Name' }).fill('Mine');
  await viewer.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(viewer.getByRole('tab', { name: 'Mine', selected: true })).toBeVisible();
  await expect(card(viewer, 'Checkout issues')).toHaveCount(0);
  await viewer.getByRole('tab', { name: 'Default' }).click();
  await expect(card(viewer, 'Checkout issues')).toBeVisible();
  await viewerCtx.close();

  // ---- The administrator resets the default to the built-in cards ----
  await page.getByRole('button', { name: 'Customize' }).click();
  await page.getByRole('button', { name: 'Reset to built-in' }).click();
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  await expect(card(page, 'Visitors')).toBeVisible();
  await expect(card(page, 'Checkout issues')).toHaveCount(0);
  await expect(cards(page)).toHaveCount(builtinCount);
});
