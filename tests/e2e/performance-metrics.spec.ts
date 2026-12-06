import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

/**
 * OpenTelemetry metrics (ADR 0046): a service exports a counter and a histogram over OTLP/HTTP; the Metrics page lists
 * them, charts the counter grouped by route, filters it, and switches the histogram to p95. The real worker stores them.
 */
const EMAIL = 'e2e@example.com';
const PASSWORD = 'a very long e2e passphrase';
const shot = async (page: import('@playwright/test').Page, name: string) => {
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png`, fullPage: true });
};
const kv = (key: string, value: string) => ({ key, value: { stringValue: value } });

test('explore OpenTelemetry metrics', async ({ page }) => {
  test.setTimeout(90_000);
  const request = page.request;
  const status = await (await request.get('/api/v1/auth/setup-status')).json();
  const auth = status.needsSetup
    ? await request.post('/api/v1/auth/setup', { data: { name: 'E2E Admin', email: EMAIL, password: PASSWORD, organizationName: 'E2E Org' } })
    : await request.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD }, headers: { 'x-forwarded-for': '198.51.100.45' } });
  expect(auth.ok()).toBe(true);
  const headers = { 'x-csrf-token': (await auth.json()).csrfToken as string };
  const orgId = (await (await request.get('/api/v1/auth/me')).json()).organizations[0].id as string;
  const project = (await (await request.post(`/api/v1/organizations/${orgId}/projects`, { headers, data: { name: `Metrics ${randomUUID().slice(0, 6)}` } })).json()).data;
  const key = await (await request.post(`/api/v1/organizations/${orgId}/api-keys`, { headers, data: { name: 'otel', type: 'SERVER_INGEST', projectId: project.id } })).json();

  // Two cumulative exports a minute apart, like an SDK's periodic reader.
  const start = Date.now() - 5 * 60_000;
  const ns = (ms: number) => `${ms}000000`;
  const exportAt = (t: number, pay: number, cart: number, buckets: string[]) => ({
    resourceMetrics: [
      {
        resource: { attributes: [kv('service.name', 'checkout'), kv('deployment.environment.name', 'production')] },
        scopeMetrics: [
          {
            metrics: [
              {
                name: 'http.server.requests',
                unit: '{request}',
                sum: {
                  aggregationTemporality: 2,
                  isMonotonic: true,
                  dataPoints: [
                    { startTimeUnixNano: ns(start), timeUnixNano: ns(t), asInt: String(pay), attributes: [kv('http.route', '/pay')] },
                    { startTimeUnixNano: ns(start), timeUnixNano: ns(t), asInt: String(cart), attributes: [kv('http.route', '/cart')] },
                  ],
                },
              },
              {
                name: 'http.server.request.duration',
                unit: 'ms',
                histogram: {
                  aggregationTemporality: 2,
                  dataPoints: [{ startTimeUnixNano: ns(start), timeUnixNano: ns(t), count: String(buckets.reduce((n, b) => n + Number(b), 0)), sum: 1000, explicitBounds: [10, 100, 1000], bucketCounts: buckets }],
                },
              },
            ],
          },
        ],
      },
    ],
  });
  for (const [t, pay, cart, buckets] of [[start + 60_000, 40, 10, ['5', '3', '2', '0']], [start + 120_000, 100, 12, ['9', '6', '4', '1']]] as const) {
    const res = await request.post('/api/v1/ingest/otlp/v1/metrics', { headers: { authorization: `Bearer ${key.token}` }, data: exportAt(t, pay, cart, [...buckets]) });
    expect(res.status()).toBe(200);
  }

  await page.goto(`/metrics?project=${project.id}&range=1h`);
  await expect(async () => {
    await page.reload();
    await expect(page.getByTestId('metric-item')).toHaveCount(2, { timeout: 1000 });
  }).toPass({ timeout: 20_000 });
  await page.getByTestId('metric-item').filter({ hasText: 'http.server.requests' }).click();
  await expect(page.getByRole('heading', { name: 'http.server.requests' })).toBeVisible();
  await expect(page.getByTestId('metric-item').filter({ hasText: 'http.server.requests' })).toContainText('counter · {request} · 2 series');

  await page.getByRole('combobox', { name: 'Aggregation' }).click();
  await page.getByRole('option', { name: 'Increase per interval' }).click();
  await page.getByRole('combobox', { name: 'Group by' }).click();
  await page.getByRole('option', { name: 'by http.route' }).click();
  await expect(page).toHaveURL(/agg=increase/);
  await expect(page).toHaveURL(/by=http.route/);
  await expect(page.getByTestId('metric-chart')).toContainText('2 series');

  await page.getByRole('combobox', { name: 'Filter key' }).click();
  await page.getByRole('option', { name: 'http.route' }).click();
  await page.getByRole('combobox', { name: 'Filter value' }).click();
  await page.getByRole('option', { name: '/cart' }).click();
  await page.getByRole('button', { name: 'Add filter' }).click();
  await expect(page.getByTestId('metric-filter')).toHaveText('http.route=/cart');
  await expect(page.getByTestId('metric-chart')).toContainText('1 series');
  await shot(page, 'metrics-counter');
  // The same view from the API: /cart grew by 2 between the exports (the first export's counter began before it).
  const api = await request.get(`/api/v1/projects/${project.id}/app-metrics/query?name=http.server.requests&agg=increase&filter=${encodeURIComponent('http.route=/cart')}&from=${new Date(start - 60_000).toISOString()}`);
  const totals = (await api.json()).groups.map((g: { points: { value: number | null }[] }) => g.points.reduce((n, p) => n + (p.value ?? 0), 0));
  expect(totals).toEqual([12]);

  await page.getByRole('button', { name: 'Remove filter http.route=/cart' }).click();
  await expect(page.getByTestId('metric-filter')).toHaveCount(0);

  await page.getByTestId('metric-item').filter({ hasText: 'http.server.request.duration' }).click();
  await page.getByRole('combobox', { name: 'Aggregation' }).click();
  await page.getByRole('option', { name: 'p95' }).click();
  await expect(page.getByTestId('metric-chart')).toContainText('1 series');
  await page.getByPlaceholder('Search metrics').fill('duration');
  await expect(page.getByTestId('metric-item')).toHaveCount(1);
  await shot(page, 'metrics-histogram');
});
