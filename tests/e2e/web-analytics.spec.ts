import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { expect, test, type APIRequestContext } from '@playwright/test';

/**
 * Real-browser analytics journey: a website on another origin loads the built SDK (IIFE bundle),
 * navigates client-side, tracks an event, and the numbers appear in the dashboard.
 */
const SDK = readFileSync(
  new URL('../../packages/sdk-browser/dist/moooni.global.js', import.meta.url),
  'utf8',
);
const EMAIL = 'e2e@example.com';
const PASSWORD = 'a very long e2e passphrase';
// Headless Chromium announces itself as "HeadlessChrome", which the bot filter (correctly) drops.
test.use({
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
});

async function signIn(request: APIRequestContext): Promise<string> {
  const status = await (await request.get('/api/v1/auth/setup-status')).json();
  const res = status.needsSetup
    ? await request.post('/api/v1/auth/setup', {
        data: { name: 'E2E Admin', email: EMAIL, password: PASSWORD, organizationName: 'E2E Org' },
      })
    : await request.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD } });
  expect(res.ok()).toBe(true);
  return (await res.json()).csrfToken as string;
}

test('browser SDK → ingestion → analytics dashboard', async ({ page, baseURL }) => {
  const csrf = await signIn(page.request);
  const me = await (await page.request.get('/api/v1/auth/me')).json();
  const orgId = me.organizations[0].id as string;
  const h = { 'x-csrf-token': csrf };
  const project = (
    await (
      await page.request.post(`/api/v1/organizations/${orgId}/projects`, {
        headers: h,
        data: { name: 'Marketing site' },
      })
    ).json()
  ).data;
  const app = (
    await (
      await page.request.post(`/api/v1/projects/${project.id}/applications`, {
        headers: h,
        data: { name: 'Website', type: 'WEBSITE', url: 'http://127.0.0.1:4100' },
      })
    ).json()
  ).data;
  const key = await (
    await page.request.post(`/api/v1/organizations/${orgId}/api-keys`, {
      headers: h,
      data: {
        name: 'site',
        type: 'BROWSER_INGEST',
        projectId: project.id,
        applicationId: app.id,
        allowedOrigins: ['http://127.0.0.1:4100'],
      },
    })
  ).json();

  // A tiny single-page site on its own origin (a real server: browsers treat routed pages as public origins).
  const html = `<!doctype html><html><head><title>Shop</title><script>${SDK}</script></head><body>
    <button id="nav" onclick="history.pushState(null,'','/pricing?utm_source=e2e');document.title='Pricing'">Pricing</button>
    <button id="buy" onclick="Moooni.track('signup',{plan:'pro'})">Sign up</button>
    <script>Moooni.init({ endpoint: ${JSON.stringify(baseURL)}, apiKey: ${JSON.stringify(key.token)}, flushInterval: 200 });</script>
  </body></html>`;
  const site = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(html));
  await new Promise<void>((r) => site.listen(4100, '127.0.0.1', r));
  test.info().annotations.push({ type: 'site', description: 'http://127.0.0.1:4100' });
  try {
    const sent: { status: number; body: string }[] = [];
    page.on('response', (r) => {
      if (r.url().includes('/api/v1/ingest/events') && r.request().method() === 'POST')
        sent.push({ status: r.status(), body: r.request().postData() ?? '' });
    });
    page.on('console', (m) => m.type() === 'error' && console.log('[site]', m.text()));
    await page.goto('http://127.0.0.1:4100/');
    await page.click('#nav');
    await page.click('#buy');
    await expect.poll(() => sent.some((r) => r.body.includes('signup')), { timeout: 10_000 }).toBe(true);
    expect(sent.every((r) => r.status === 202)).toBe(true);
  } finally {
    site.close();
  }

  await page.goto(`/analytics?project=${project.id}`);
  await expect(page.getByRole('heading', { name: 'Analytics' })).toBeVisible();
  await expect(async () => {
    await page.reload();
    await expect(page.getByTitle('Filter by /pricing')).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(page.getByText('1 online')).toBeVisible();

  await page.getByRole('tab', { name: 'UTM source' }).click();
  await expect(page.getByTitle('Filter by e2e')).toBeVisible();
  await page.getByRole('tab', { name: 'Custom events' }).click();
  await page.getByTitle('Filter by signup').click();
  await expect(page).toHaveURL(/event=signup/);
  await expect(page.getByRole('button', { name: 'Remove filter Event' })).toBeVisible();

  await page.getByLabel('Goal name').fill('Signed up');
  await page.getByLabel('Goal type').click();
  await page.getByRole('option', { name: 'Event' }).click();
  await page.getByLabel('Goal value').fill('signup');
  await page.getByRole('button', { name: 'Add' }).click();
  await expect(page.getByText('Signed up')).toBeVisible();
  await expect(page.getByText('100.0%')).toBeVisible();

  await page.getByRole('button', { name: 'Remove filter Event' }).click();
  await page.getByLabel('Funnel step 2').fill('path:/pricing');
  await expect(page.getByText('−0 dropped off')).toBeHidden();
  await expect(page.locator('ol li').nth(1)).toContainText('100%');
  await page.screenshot({ path: 'test-results/analytics-page.png', fullPage: true });
});
