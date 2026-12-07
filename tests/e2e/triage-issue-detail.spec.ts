import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

/**
 * Issue page triage (ADR 0050): tag breakdown with the browser from the browser SDK, period toggle, stepping through
 * events in both directions, the event list, and readable breadcrumbs and tags. Specs run alphabetically;
 * onboarding.spec.ts runs first.
 */
const EMAIL = 'e2e@example.com';
const PASSWORD = 'a very long e2e passphrase';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

test('tags, period, event navigation, event list, breadcrumbs', async ({ page }) => {
  test.setTimeout(60_000);
  const request = page.request;
  const auth = await request.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD }, headers: { 'x-forwarded-for': '198.51.100.44' } });
  expect(auth.ok(), await auth.text()).toBe(true);
  const headers = { 'x-csrf-token': (await auth.json()).csrfToken as string };
  const orgId = (await (await request.get('/api/v1/auth/me')).json()).organizations[0].id as string;
  const project = (await (await request.post(`/api/v1/organizations/${orgId}/projects`, { headers, data: { name: `Detail ${randomUUID().slice(0, 6)}` } })).json()).data;
  const key = await (await request.post(`/api/v1/organizations/${orgId}/api-keys`, { headers, data: { name: 'web', type: 'BROWSER_INGEST', projectId: project.id } })).json();

  const base = Date.now() - 5 * 60_000;
  const error = (i: number, release: string) => ({
    event_type: 'ERROR',
    event_id: randomUUID(),
    timestamp: new Date(base + i * 10_000).toISOString(),
    release,
    environment: 'production',
    data: {
      exceptions: [{ type: 'CheckoutError', value: `payment failed #${i}`, stacktrace: { frames: [{ filename: 'src/checkout.ts', function: 'pay', lineno: 12, in_app: true }] } }],
      request: { url: `https://shop.test/checkout?step=${i}` },
      tags: { plan: i === 0 ? 'free' : 'pro' },
      breadcrumbs: [
        { timestamp: new Date(base + i * 10_000 - 3000).toISOString(), category: 'navigation', message: '/checkout' },
        { timestamp: new Date(base + i * 10_000 - 1000).toISOString(), category: 'http', level: 'error', message: 'POST https://api.shop.test/pay', data: { status: 502, duration_ms: 840 } },
      ],
    },
  });
  const send = async (ua: string, events: unknown[]) => {
    const r = await request.post('/api/v1/ingest/errors', { headers: { authorization: `Bearer ${key.token}`, 'user-agent': ua }, data: { events } });
    expect(r.status(), await r.text()).toBe(202);
  };
  await send(CHROME, [error(0, '1.0.0'), error(1, '1.0.0')]);
  await send(IPHONE, [error(2, '1.1.0')]);

  await page.goto(`/issues?project=${project.id}`);
  const row = page.getByRole('link', { name: /CheckoutError/ });
  await expect(async () => {
    await page.reload();
    await expect(row).toContainText('3', { timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await row.click();

  // Tag breakdown: browsers from the User-Agent, URL paths, custom tags.
  const tags = page.getByTestId('issue-tags');
  await expect(tags).toContainText('Browser');
  await expect(tags).toContainText('Chrome');
  await expect(tags).toContainText('67%');
  await expect(tags).toContainText('Safari');
  await expect(tags).toContainText('/checkout');
  await expect(tags).toContainText('plan');
  await expect(tags).toContainText('last 14 days');

  // Newest event first, with its browser, breadcrumbs and tags.
  const ev = page.getByTestId('event');
  await expect(ev.getByText('payment failed #2')).toBeVisible();
  await expect(ev.getByText('latest', { exact: true })).toBeVisible();
  await expect(ev.getByText('Safari · iOS · mobile')).toBeVisible();
  const crumbs = page.getByTestId('breadcrumbs');
  await expect(crumbs).toContainText('POST');
  await expect(crumbs).toContainText('502');
  await expect(crumbs).toContainText('840 ms');
  await expect(crumbs).toContainText('-1.0 s');
  await expect(page.getByTestId('event-tags')).toContainText('plan');
  await page.screenshot({ path: 'test-results/issue-detail.png', fullPage: true });

  // Step older, older, then the ends.
  await page.getByRole('button', { name: 'Older event' }).click();
  await expect(ev.getByText('payment failed #1')).toBeVisible();
  await expect(page).toHaveURL(/event=/);
  await page.getByRole('button', { name: 'Older event' }).click();
  await expect(ev.getByText('payment failed #0')).toBeVisible();
  await expect(ev.getByText('first', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Older event' })).toBeDisabled();
  await page.getByRole('button', { name: 'Newer event' }).click();
  await expect(ev.getByText('payment failed #1')).toBeVisible();
  // A reload keeps the event (shareable link).
  await page.reload();
  await expect(ev.getByText('payment failed #1')).toBeVisible();
  await page.getByRole('button', { name: 'Newest event' }).click();
  await expect(ev.getByText('payment failed #2')).toBeVisible();
  await page.getByRole('button', { name: 'Oldest event' }).click();
  await expect(ev.getByText('payment failed #0')).toBeVisible();

  // The list of every event; choosing one opens it.
  await page.getByRole('tab', { name: 'All events' }).click();
  const list = page.getByTestId('issue-event-list');
  await expect(list.locator('tbody tr')).toHaveCount(3);
  await expect(list).toContainText('Chrome · Windows');
  await page.screenshot({ path: 'test-results/issue-events-list.png', fullPage: true });
  await list.getByText('payment failed #1').click();
  await expect(page.getByTestId('event-time')).toBeVisible();
  await expect(ev.getByText('payment failed #1')).toBeVisible();

  // Filter by a tag value: navigation, the list and the tag panel narrow to Chrome's events; the URL keeps it.
  await page.getByRole('tab', { name: 'Event', exact: true }).click();
  await tags.getByRole('button', { name: /Chrome/ }).click();
  const filters = page.getByTestId('event-filters');
  await expect(filters).toContainText('Browser');
  await expect(filters).toContainText('Chrome');
  await expect(page).toHaveURL(/tag=browser%3DChrome|tag=browser=Chrome/);
  await expect(ev.getByText('payment failed #1')).toBeVisible(); // newest Chrome event
  await expect(tags.getByRole('button', { name: /Safari/ })).toHaveCount(0);
  await expect(tags.getByRole('button', { name: /Chrome/ })).toHaveAttribute('aria-pressed', 'true');
  await page.screenshot({ path: 'test-results/issue-filtered.png', fullPage: true });
  await page.getByRole('button', { name: 'Older event' }).click();
  await expect(ev.getByText('payment failed #0')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Older event' })).toBeDisabled();
  await page.getByRole('tab', { name: 'All events' }).click();
  await expect(list.locator('tbody tr')).toHaveCount(2);
  // Two filters at once; then a reload keeps them.
  await tags.getByRole('button', { name: /free/ }).click();
  await expect(list.locator('tbody tr')).toHaveCount(1);
  await page.reload();
  await expect(page.getByTestId('event-filters')).toContainText('free');
  await expect(page.getByTestId('event')).toContainText('payment failed #0');
  // Removing the filters brings every event back.
  await page.getByRole('button', { name: 'Clear' }).click();
  await expect(page.getByTestId('event-filters')).toHaveCount(0);
  await expect(page.getByTestId('event')).toContainText('payment failed #2');

  // Period toggle: the stats follow.
  await page.getByRole('tab', { name: '24 h' }).click();
  await expect(page).toHaveURL(/period=24h/);
  await expect(tags).toContainText('last 24 hours');
  await expect(page.getByText('Events · last 24 hours')).toBeVisible();
});
