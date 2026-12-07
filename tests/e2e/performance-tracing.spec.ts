import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { NodeClient } from '../../packages/sdk-node/src/index.ts';
import { expressRequestHandler } from '../../packages/sdk-node/src/integrations/express.ts';

/**
 * Distributed tracing acceptance: a page (browser SDK) calls the shop backend, which calls the inventory backend
 * (both with the Node SDK). All three segments arrive as one trace and render as a waterfall.
 */
const SDK = readFileSync(new URL('../../packages/sdk-browser/dist/moooni.global.js', import.meta.url), 'utf8');
const EMAIL = 'e2e@example.com';
const PASSWORD = 'a very long e2e passphrase';
const SHOP = 'http://127.0.0.1:4110';
const INVENTORY = 'http://127.0.0.1:4111';
test.use({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' });

async function signIn(request: APIRequestContext): Promise<string> {
  const status = await (await request.get('/api/v1/auth/setup-status')).json();
  const res = status.needsSetup
    ? await request.post('/api/v1/auth/setup', { data: { name: 'E2E Admin', email: EMAIL, password: PASSWORD, organizationName: 'E2E Org' } })
    : await request.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD } });
  expect(res.ok()).toBe(true);
  return (await res.json()).csrfToken as string;
}

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
/** A plain node:http service instrumented with the SDK's request handler. */
function service(client: NodeClient, port: number, handle: Handler) {
  const mw = expressRequestHandler(() => client);
  const server = createServer((req, res) => mw(req as never, res as never, () => void Promise.resolve(handle(req, res)).catch(() => res.writeHead(500).end())));
  return new Promise<typeof server>((r) => server.listen(port, '127.0.0.1', () => r(server)));
}

test('browser → shop → inventory renders as one trace', async ({ page, baseURL }) => {
  const csrf = await signIn(page.request);
  const me = await (await page.request.get('/api/v1/auth/me')).json();
  const orgId = me.organizations[0].id as string;
  const h = { 'x-csrf-token': csrf };
  const post = async (path: string, data: unknown) => {
    const r = await page.request.post(path, { headers: h, data });
    expect(r.ok(), await r.text()).toBe(true);
    return (await r.json()).data;
  };
  const project = await post(`/api/v1/organizations/${orgId}/projects`, { name: 'Tracing shop' });
  const site = await post(`/api/v1/projects/${project.id}/applications`, { name: 'Shop web', type: 'WEBSITE', url: SHOP });
  const key = async (data: unknown) => (await page.request.post(`/api/v1/organizations/${orgId}/api-keys`, { headers: h, data })).json();
  const bk = await key({ name: 'web', type: 'BROWSER_INGEST', projectId: project.id, applicationId: site.id, allowedOrigins: [SHOP] });
  const sk = await key({ name: 'backend', type: 'SERVER_INGEST', projectId: project.id });

  const common = { endpoint: baseURL!, apiKey: sk.token as string, captureUnhandled: false, flushInterval: 100, tracesSampleRate: 1, environment: 'production', hostId: 'app-host', processMetricsInterval: 1000 };
  const shopClient = new NodeClient({ ...common, service: 'shop-api' });
  const invClient = new NodeClient({ ...common, service: 'inventory' });
  const html = `<!doctype html><html><head><title>Shop</title><script>${SDK}</script></head><body><h1>Checkout</h1><p id="out"></p>
    <script>
      Moooni.init({ endpoint: ${JSON.stringify(baseURL)}, apiKey: ${JSON.stringify(bk.token)}, flushInterval: 200, tracesSampleRate: 1, features: { pageViews: false } });
      fetch('/api/checkout?cart=7').then((r) => r.json()).then((j) => (document.getElementById('out').textContent = 'stock ' + j.qty));
    </script></body></html>`;
  const inventory = await service(invClient, 4111, async (_req, res) => {
    await new Promise((r) => setTimeout(r, 40)); // the "database"
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"qty":3}');
  });
  const shop = await service(shopClient, 4110, async (req, res) => {
    if (req.url?.startsWith('/api/checkout')) {
      const stock = await (await fetch(`${INVENTORY}/stock/123`)).json();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(stock));
    } else res.writeHead(200, { 'content-type': 'text/html' }).end(html);
  });

  let traceId = '';
  try {
    page.on('request', (r) => {
      const tp = r.headers().traceparent;
      if (r.url().startsWith(`${SHOP}/api/checkout`) && tp) traceId = tp.split('-')[1]!;
    });
    await page.goto(`${SHOP}/checkout`);
    await expect(page.getByText('stock 3')).toBeVisible();
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    // The page load ends after 1 s of network idle; then the SDKs flush.
    await expect
      .poll(async () => (await page.request.get(`/api/v1/organizations/${orgId}/traces/${traceId}`)).status() === 200 && (await (await page.request.get(`/api/v1/organizations/${orgId}/traces/${traceId}`)).json()).data.transactions.length, { timeout: 20_000 })
      .toBe(3);
  } finally {
    await shopClient.close(2000);
    await invClient.close(2000);
    shop.close();
    inventory.close();
  }

  const t = (await (await page.request.get(`/api/v1/organizations/${orgId}/traces/${traceId}`)).json()).data;
  const [load, api, inv] = t.transactions as { name: string; op: string; spanId: string; parentSpanId: string | null; service: string | null }[];
  expect(load).toMatchObject({ op: 'pageload', name: '/checkout', parentSpanId: null });
  expect(api).toMatchObject({ op: 'http.server', name: 'GET /api/checkout', service: 'shop-api' });
  expect(inv).toMatchObject({ op: 'http.server', name: 'GET /stock/:id', service: 'inventory' });
  // Parent links: shop ← browser fetch span, inventory ← shop's outgoing call span.
  const spans = t.spans as { spanId: string; transactionSpanId: string; op: string; description: string | null }[];
  expect(spans.find((s) => s.spanId === api!.parentSpanId)).toMatchObject({ transactionSpanId: load!.spanId, op: 'http.client' });
  expect(spans.find((s) => s.spanId === inv!.parentSpanId)).toMatchObject({ transactionSpanId: api!.spanId, op: 'http.client', description: `GET ${INVENTORY}/stock/123` });

  // UI: the waterfall shows the three segments nested, and the performance list links to them.
  await page.goto(`/traces/${traceId}`);
  const rows = page.getByTestId('waterfall-row');
  await expect(rows.filter({ hasText: 'GET /stock/:id' })).toBeVisible();
  await expect(rows.filter({ hasText: 'GET /api/checkout' }).first()).toBeVisible();
  await expect(page.getByText('Segments 3')).toBeVisible();
  await rows.filter({ hasText: 'GET /stock/:id' }).click();
  await expect(page.getByTestId('span-detail')).toContainText('inventory');
  if (process.env.E2E_SHOTS) await page.screenshot({ path: 'test-results/trace-waterfall.png', fullPage: true });

  await page.goto(`/performance?project=${project.id}`);
  await expect(page.getByRole('heading', { name: 'Performance' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'GET /api/checkout' })).toBeVisible();
  // Applications: the page load came with the website's key, the backends with a key not tied to an application.
  const txRow = (name: string) => page.getByRole('row').filter({ has: page.getByRole('link', { name, exact: true }) });
  await expect(txRow('/checkout').getByTestId('tx-app')).toHaveText('Shop web');
  await expect(txRow('GET /api/checkout').getByTestId('tx-app')).toHaveText('No application');
  await page.getByLabel('Application').click();
  await page.getByRole('option', { name: 'Shop web' }).click();
  await expect(page).toHaveURL(new RegExp(`app=${site.id}`));
  await expect(page.getByRole('link', { name: '/checkout', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'GET /api/checkout' })).toHaveCount(0);
  await page.getByLabel('Application').click();
  await page.getByRole('option', { name: 'No application' }).click();
  await expect(page.getByRole('link', { name: 'GET /stock/:id' })).toBeVisible();
  await expect(page.getByRole('link', { name: '/checkout', exact: true })).toHaveCount(0);
  await page.getByLabel('Application').click();
  await page.getByRole('option', { name: 'All applications' }).click();
  await page.getByRole('tab', { name: 'Web Vitals' }).click();
  await expect(page.getByRole('link', { name: '/checkout', exact: true })).toBeVisible();
  if (process.env.E2E_SHOTS) {
    await page.waitForTimeout(1500); // chart animation
    await page.screenshot({ path: 'test-results/performance-page.png', fullPage: true });
  }
  // Process metrics from the same two Node services.
  await page.getByRole('tab', { name: 'Node.js runtime' }).click();
  await expect(page.getByRole('cell', { name: /app-host pid/ })).toBeVisible();
  await page.getByLabel('Service').click();
  await expect(page.getByRole('option', { name: /inventory/ })).toBeVisible();
  await expect(page.getByRole('option', { name: /shop-api/ })).toBeVisible();
  await page.keyboard.press('Escape');
  if (process.env.E2E_SHOTS) {
    await page.waitForTimeout(1500);
    await page.screenshot({ path: 'test-results/runtime-tab.png', fullPage: true });
  }
  await page.getByRole('tab', { name: 'Transactions' }).click();
  await page.getByRole('link', { name: 'GET /api/checkout' }).click();
  await expect(page.getByRole('heading', { name: 'GET /api/checkout' })).toBeVisible();
  // The detail keeps the row's application.
  await expect(page).toHaveURL(/app=none/);
  await expect(page.getByLabel('Application')).toHaveText('No application');
  await page.getByRole('tab', { name: 'Recent' }).click();
  await page.locator(`a[href="/traces/${traceId}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/traces/${traceId}`));
  if (process.env.E2E_SHOTS) {
    await page.goto(`/performance/${project.id}/transaction?name=${encodeURIComponent('GET /api/checkout')}`);
    await page.waitForTimeout(1500);
    await page.screenshot({ path: 'test-results/transaction-page.png', fullPage: true });
  }
});
