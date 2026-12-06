import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';

/**
 * Error issues triage and live log tail, through the real UI, API, queue and worker.
 * Specs run alphabetically with one worker; onboarding.spec.ts must run first (it expects a fresh instance).
 */
const EMAIL = 'e2e@example.com';
const PASSWORD = 'a very long e2e passphrase';

async function setup(request: APIRequestContext) {
  const status = await (await request.get('/api/v1/auth/setup-status')).json();
  const auth = status.needsSetup
    ? await request.post('/api/v1/auth/setup', { data: { name: 'E2E Admin', email: EMAIL, password: PASSWORD, organizationName: 'E2E Org' } })
    : await request.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD } });
  expect(auth.ok()).toBe(true);
  const headers = { 'x-csrf-token': (await auth.json()).csrfToken as string };
  const orgId = (await (await request.get('/api/v1/auth/me')).json()).organizations[0].id as string;
  const project = (await (await request.post(`/api/v1/organizations/${orgId}/projects`, { headers, data: { name: `Errors ${randomUUID().slice(0, 6)}` } })).json()).data;
  const key = await (await request.post(`/api/v1/organizations/${orgId}/api-keys`, { headers, data: { name: 'srv', type: 'SERVER_INGEST', projectId: project.id } })).json();
  return { projectId: project.id as string, token: key.token as string };
}

test('error issue: appears grouped, resolve with a comment', async ({ page }) => {
  const { projectId, token } = await setup(page.request);
  const frames = [{ filename: 'src/checkout.ts', function: 'pay', lineno: 12, in_app: true, context_line: 'throw new PaymentError(code)' }];
  const event = () => ({
    event_type: 'ERROR',
    event_id: randomUUID(),
    timestamp: new Date().toISOString(),
    release: '1.2.0',
    data: { exceptions: [{ type: 'PaymentError', value: `declined ${randomUUID()}`, stacktrace: { frames } }] },
  });
  const res = await page.request.post('/api/v1/ingest/errors', { headers: { authorization: `Bearer ${token}` }, data: { events: [event(), event(), event()] } });
  expect(res.status()).toBe(202);

  await page.goto(`/issues?project=${projectId}`);
  const row = page.getByRole('link', { name: /PaymentError/ });
  await expect(async () => {
    await page.reload();
    await expect(row).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(row).toHaveCount(1); // three occurrences, one issue
  await row.click();

  await expect(page.getByRole('heading', { name: /PaymentError/ })).toBeVisible();
  await expect(page.getByText('throw new PaymentError(code)')).toBeVisible();
  await page.getByLabel('Comment').fill('Gateway config fixed in 1.2.1');
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(page.getByText('Gateway config fixed in 1.2.1')).toBeVisible();
  await page.getByRole('button', { name: 'Resolve', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Reopen' })).toBeVisible();
  await page.screenshot({ path: 'test-results/issue-detail.png', fullPage: true });

  await page.goto(`/issues?project=${projectId}&status=resolved`);
  await expect(page.getByRole('link', { name: /PaymentError/ })).toBeVisible();
});

test('live tail shows new logs as they arrive', async ({ page }) => {
  const { projectId, token } = await setup(page.request);
  await page.goto(`/logs?project=${projectId}`);
  await page.getByLabel('Live tail').check();
  await expect(page.locator('[title="open"]')).toBeVisible({ timeout: 10_000 });
  const message = `tail ${randomUUID()}`;
  const res = await page.request.post('/api/v1/ingest/logs', {
    headers: { authorization: `Bearer ${token}` },
    data: { events: [{ event_type: 'LOG', severity: 'WARN', service: 'tail', data: { message } }] },
  });
  expect(res.status()).toBe(202);
  await expect(page.getByText(message)).toBeVisible({ timeout: 15_000 });
});
