import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

/**
 * Uptime → alert → incident, through the UI, with the real worker: a local site (allowed by UPTIME_ALLOW_CIDRS in
 * playwright.config.ts) goes down, a webhook channel receives "opened", the incident is acknowledged and resolved.
 */
const EMAIL = 'e2e@example.com';
const PASSWORD = 'a very long e2e passphrase';

let failing = false;
/** E2E_SHOTS=<dir> saves screenshots of the pages for a visual check. */
const shot = async (page: import('@playwright/test').Page, name: string) => {
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png`, fullPage: true });
};
const hooks: { event: string }[] = [];
const site = http.createServer((_req, res) => (failing ? (res.writeHead(503), res.end('down for e2e')) : res.end('<h1>Shop is open</h1>')));
const hook = http.createServer((req, res) => {
  let b = '';
  req.on('data', (d) => (b += d));
  req.on('end', () => {
    hooks.push(JSON.parse(b));
    res.end();
  });
});
const listen = async (s: http.Server) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

test.afterAll(() => {
  site.close();
  hook.close();
});

test('monitor goes down, alert opens an incident, team acknowledges and resolves it', async ({ page }) => {
  test.setTimeout(150_000);
  const siteUrl = await listen(site);
  const hookUrl = await listen(hook);
  const request = page.request;
  const status = await (await request.get('/api/v1/auth/setup-status')).json();
  const auth = status.needsSetup
    ? await request.post('/api/v1/auth/setup', { data: { name: 'E2E Admin', email: EMAIL, password: PASSWORD, organizationName: 'E2E Org' } })
    : await request.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD } });
  const headers = { 'x-csrf-token': (await auth.json()).csrfToken as string };
  const orgId = (await (await request.get('/api/v1/auth/me')).json()).organizations[0].id as string;
  const projectName = `Uptime ${randomUUID().slice(0, 6)}`;
  const project = (await (await request.post(`/api/v1/organizations/${orgId}/projects`, { headers, data: { name: projectName } })).json()).data;

  // Create the monitor through the UI.
  await page.goto(`/uptime?project=${project.id}`);
  await expect(page.getByText('No monitors yet')).toBeVisible();
  await page.getByRole('button', { name: 'New monitor' }).click();
  await page.getByLabel('Name').fill('Shop homepage');
  await page.getByLabel('URL').fill(`${siteUrl}/`);
  await page.getByLabel('Keyword in response (optional)').fill('Shop is open');
  await page.getByLabel('Interval (s)').fill('20');
  await page.getByLabel('Timeout (ms)').fill('3000');
  await page.getByLabel('Failures before down').fill('1');
  await page.getByRole('button', { name: 'Test now' }).click();
  await expect(page.getByText('Check passed')).toBeVisible();
  await page.getByRole('button', { name: 'Create monitor' }).click();
  const row = page.getByRole('link', { name: /Shop homepage/ });
  await expect(row).toBeVisible();
  await expect(row.getByTitle('Up')).toBeVisible({ timeout: 20_000 });

  // Channel and rule through the UI.
  await page.goto(`/alerts?project=${project.id}`);
  await page.getByRole('tab', { name: 'Channels' }).click();
  await page.getByRole('button', { name: 'New channel' }).click();
  await page.getByLabel('Name').fill('Ops webhook');
  await page.getByRole('combobox', { name: 'Channel type' }).click();
  await page.getByRole('option', { name: 'Webhook' }).click();
  await page.getByLabel('URL').fill(`${hookUrl}/moooni`);
  await page.getByRole('button', { name: 'Add channel' }).click();
  await expect(page.getByText('Ops webhook')).toBeVisible();
  await page.getByRole('button', { name: 'Test' }).click();
  await expect(page.getByText('Test message sent')).toBeVisible();

  await page.getByRole('tab', { name: 'Rules' }).click();
  await page.getByRole('button', { name: 'New rule' }).click();
  await page.getByLabel('Name').fill('Website down');
  await expect(page.getByRole('checkbox')).toBeChecked(); // new rules notify every channel by default
  await page.getByRole('button', { name: 'Create rule' }).click();
  await expect(page.getByText('Website down')).toBeVisible();
  await shot(page, 'alerts');

  // The site goes down: the next check confirms it (threshold 1) and the webhook hears about it.
  failing = true;
  await expect.poll(() => hooks.map((h) => h.event), { timeout: 45_000 }).toContain('opened');
  await page.goto('/incidents');
  const incident = page.getByRole('link', { name: /Website down: Shop homepage/ });
  await expect(incident).toBeVisible();
  await expect(page.getByRole('button', { name: /Notifications \(\d+ unread\)/ })).toBeVisible({ timeout: 35_000 });

  await incident.click();
  await expect(page.getByText('unexpected status 503').first()).toBeVisible();
  await page.getByRole('button', { name: 'Acknowledge' }).click();
  await expect(page.getByText('Acknowledged', { exact: true })).toBeVisible();
  await page.getByLabel('Comment').fill('Restarting the shop pods');
  await page.getByRole('button', { name: 'Comment' }).click();
  await expect(page.getByText('Restarting the shop pods')).toBeVisible();
  await shot(page, 'incident');

  // Recovery resolves the incident automatically.
  failing = false;
  await expect(page.getByText('Resolved', { exact: true })).toBeVisible({ timeout: 45_000 });
  await expect(page.getByText('Resolved automatically (all alerts recovered)')).toBeVisible();
  await expect.poll(() => hooks.map((h) => h.event), { timeout: 15_000 }).toContain('resolved');

  // The monitor page shows the outage.
  await page.goto(`/uptime?project=${project.id}`);
  await page.getByRole('link', { name: /Shop homepage/ }).click();
  await expect(page.getByRole('heading', { name: 'Shop homepage' })).toBeVisible();
  await expect(page.getByText('Outages (90 days)')).toBeVisible();
  await expect(page.getByText('unexpected status 503').first()).toBeVisible();
  await page.waitForTimeout(1500); // chart animation
  await shot(page, 'monitor');
  await page.goto(`/uptime?project=${project.id}`);
  await expect(page.getByTitle('Up').first()).toBeVisible();
  await shot(page, 'uptime');
});
