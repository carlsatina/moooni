import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

/**
 * Analytics → Sessions (ADR 0042): the list, one visit's timeline with a browser error linked to its issue, and the
 * organization setting that turns individual sessions off. Specs run alphabetically; onboarding.spec.ts runs first.
 */
const EMAIL = 'e2e@example.com';
const PASSWORD = 'a very long e2e passphrase';
const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ORIGIN = 'https://shop.e2e.test';

test('sessions list, a visit as a timeline, and the setting that turns it off', async ({ page }) => {
  test.setTimeout(60_000);
  const request = page.request;
  const auth = await request.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD }, headers: { 'x-forwarded-for': '198.51.100.40' } });
  expect(auth.ok()).toBe(true);
  const headers = { 'x-csrf-token': (await auth.json()).csrfToken as string };
  const orgId = (await (await request.get('/api/v1/auth/me')).json()).organizations[0].id as string;
  const name = `Shop ${randomUUID().slice(0, 6)}`;
  const project = (await (await request.post(`/api/v1/organizations/${orgId}/projects`, { headers, data: { name } })).json()).data;
  const app = (await (await request.post(`/api/v1/projects/${project.id}/applications`, { headers, data: { name: 'Site', type: 'WEBSITE', url: ORIGIN } })).json()).data;
  const key = await (
    await request.post(`/api/v1/organizations/${orgId}/api-keys`, { headers, data: { name: 'site', type: 'BROWSER_INGEST', projectId: project.id, applicationId: app.id, allowedOrigins: [ORIGIN] } })
  ).json();
  const t = Date.now() - 10 * 60_000;
  const at = (ms: number) => new Date(t + ms).toISOString();
  const res = await request.post('/api/v1/ingest/events', {
    headers: { authorization: `Bearer ${key.token}`, origin: ORIGIN, 'user-agent': CHROME },
    data: {
      events: [
        { event_type: 'PAGE_VIEW', session_id: 'visit-1', timestamp: at(0), data: { url: `${ORIGIN}/`, title: 'Home', referrer: 'https://news.example.org/post' } },
        { event_type: 'PAGE_VIEW', session_id: 'visit-1', timestamp: at(40_000), data: { url: `${ORIGIN}/pricing`, title: 'Pricing' } },
        { event_type: 'CUSTOM_EVENT', session_id: 'visit-1', timestamp: at(55_000), data: { name: 'Plan chosen', path: '/pricing', properties: { plan: 'pro' } } },
        { event_type: 'PAGE_VIEW', session_id: 'visit-1', timestamp: at(60_000), data: { url: `${ORIGIN}/checkout`, title: 'Checkout' } },
        {
          event_type: 'ERROR', session_id: 'visit-1', timestamp: at(62_000),
          data: { exceptions: [{ type: 'TypeError', value: "Cannot read properties of undefined (reading 'total')", stacktrace: { frames: [{ filename: `${ORIGIN}/assets/app.js`, function: 'renderCart', lineno: 1, colno: 9, in_app: true }] } }] },
        },
        { event_type: 'PAGE_VIEW', session_id: 'visit-2', timestamp: at(120_000), data: { url: `${ORIGIN}/blog`, title: 'Blog' } },
      ],
    },
  });
  expect(res.status(), await res.text()).toBe(202);

  // Overview → Sessions tab, for this project.
  await page.goto(`/analytics?project=${project.id}`);
  await page.getByRole('link', { name: 'Sessions' }).click();
  await expect(page).toHaveURL(/\/analytics\/sessions\?/);
  const rows = page.getByTestId('session-row');
  await expect(async () => {
    await page.reload();
    await expect(rows).toHaveCount(2, { timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(page.getByTestId('session-total')).toHaveText('2 sessions');
  await expect(rows.nth(0)).toContainText('/blog');
  await expect(rows.nth(1)).toContainText('/ → /checkout');
  await expect(rows.nth(1)).toContainText('from news.example.org');
  await expect(rows.nth(1)).toContainText('Chrome');
  await expect(rows.nth(1)).toContainText('macOS');

  // Search narrows the list.
  await page.getByLabel('Search sessions').fill('pricing');
  await expect(rows).toHaveCount(1);
  await expect(page.getByTestId('session-total')).toHaveText('1 session');

  // One visit as a timeline; the link survives a reload.
  await rows.first().click();
  const dialog = page.getByRole('dialog');
  const timeline = dialog.getByTestId('session-timeline').locator('li');
  await expect(timeline).toHaveCount(5);
  await expect(timeline.nth(0)).toContainText('/');
  await expect(timeline.nth(0)).toContainText('40s on page');
  await expect(timeline.nth(2)).toContainText('Plan chosen');
  await expect(timeline.nth(2)).toContainText('plan: pro');
  await expect(timeline.nth(4)).toContainText("TypeError: Cannot read properties of undefined (reading 'total')");
  await expect(page).toHaveURL(/session=visit-1/);
  await page.screenshot({ path: 'test-results/analytics-session.png' });
  await page.reload();
  await expect(page.getByRole('dialog').getByTestId('session-timeline').locator('li')).toHaveCount(5);
  await page.getByRole('dialog').getByRole('link', { name: /TypeError/ }).click();
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]+/);
  await expect(page.getByText("Cannot read properties of undefined (reading 'total')").first()).toBeVisible();

  // Impact: one visit, and it ended at the error.
  await expect(page.getByTestId('issue-sessions')).toContainText('Sessions · 14 days');
  await expect(page.getByTestId('issue-sessions')).toContainText('1');
  await expect(page.getByTestId('issue-sessions')).toContainText('100% left right after');
  await page.screenshot({ path: 'test-results/issue-sessions.png' });

  // The issue's event shows the journey to the error: what the visitor did before it, and that the visit ended there.
  const journey = page.getByTestId('journey').locator('li');
  await expect(journey).toHaveCount(6);
  await expect(journey.nth(0)).toContainText('−1m 2s');
  await expect(journey.nth(0)).toContainText('/ · from news.example.org');
  await expect(journey.nth(1)).toContainText('/pricing');
  await expect(journey.nth(2)).toContainText('Plan chosen on /pricing');
  await expect(journey.nth(3)).toContainText('−2s');
  await expect(journey.nth(3)).toContainText('/checkout');
  await expect(journey.nth(4)).toHaveAttribute('data-current', 'true');
  await expect(journey.nth(4)).toContainText('This error');
  await expect(page.getByTestId('journey-ended')).toContainText('the visit ended here');
  await page.getByTestId('journey').scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/issue-journey.png', fullPage: true });
  await page.getByRole('link', { name: 'Open full session →' }).click();
  await expect(page).toHaveURL(/\/analytics\/sessions\?.*session=visit-1/);
  await expect(page.getByRole('dialog').getByTestId('session-timeline').locator('li')).toHaveCount(5);

  // An administrator turns individual sessions off: the tab is gone and its address shows the overview.
  await page.goto('/settings');
  await page.getByLabel('Show individual sessions in Analytics').click();
  await expect(page.getByLabel('Show individual sessions in Analytics')).not.toBeChecked();
  await page.goto(`/analytics/sessions?project=${project.id}`);
  await expect(page).toHaveURL(/\/analytics\?/);
  await expect(page.getByRole('link', { name: 'Sessions' })).toHaveCount(0);
  await expect(page.getByText('Page views').first()).toBeVisible();
  // Back on for the other specs.
  const on = await request.patch(`/api/v1/organizations/${orgId}`, { headers, data: { analyticsSessions: true } });
  expect(on.ok()).toBe(true);
});
