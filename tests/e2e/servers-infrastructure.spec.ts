import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

/** Infrastructure pages with metrics ingested through the agent endpoints (same payloads as agents/infrastructure-go). */
const EMAIL = 'e2e@example.com';
const PASSWORD = 'a very long e2e passphrase';

test('servers list and server detail with containers', async ({ page }) => {
  const request = page.request;
  const status = await (await request.get('/api/v1/auth/setup-status')).json();
  const auth = status.needsSetup
    ? await request.post('/api/v1/auth/setup', { data: { name: 'E2E Admin', email: EMAIL, password: PASSWORD, organizationName: 'E2E Org' } })
    : await request.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD } });
  const headers = { 'x-csrf-token': (await auth.json()).csrfToken as string };
  const orgId = (await (await request.get('/api/v1/auth/me')).json()).organizations[0].id as string;
  const project = (await (await request.post(`/api/v1/organizations/${orgId}/projects`, { headers, data: { name: `Infra ${randomUUID().slice(0, 6)}` } })).json()).data;
  const key = await (await request.post(`/api/v1/organizations/${orgId}/api-keys`, { headers, data: { name: 'agent', type: 'AGENT', projectId: project.id } })).json();
  const agent = { authorization: `Bearer ${key.token}` };

  const now = Date.now();
  const base = { host_id: 'e2e-host-1', environment: 'production' };
  const hb = {
    ...base, event_type: 'HEARTBEAT', event_id: randomUUID(), timestamp: new Date(now).toISOString(),
    data: {
      agent_version: '0.1.0', interval_sec: 30, heartbeat_sec: 60, docker: { enabled: true, available: true }, buffer: { batches: 0, bytes: 0, dropped: 0 },
      inventory: { hostname: 'web-e2e-1', os: 'linux', platform: 'ubuntu', platform_version: '24.04', kernel: '6.8.0', arch: 'x86_64', cpu_model: 'EPYC', cores: 8, mem_total: 16e9, boot_time: Math.floor(now / 1000) - 86400 * 3 },
    },
  };
  const host = (i: number) => ({
    ...base, event_type: 'METRIC', event_id: randomUUID(), timestamp: new Date(now - (20 - i) * 60_000).toISOString(),
    data: {
      kind: 'host', cpu: { usage_pct: 20 + i, user_pct: 10, system_pct: 5, iowait_pct: 1, steal_pct: 0, cores: 8 }, load: { l1: 1.5, l5: 1.2, l15: 1 },
      mem: { total: 16e9, used: 6e9, available: 10e9, used_pct: 37.5, swap_total: 0, swap_used: 0 },
      disks: [{ mount: '/', device: '/dev/nvme0n1p1', fstype: 'ext4', total: 5e11, used: 4.6e11, used_pct: 92, inodes_used_pct: 10 }],
      disk_io: [{ device: 'nvme0n1', read_bps: 1e5, write_bps: 3e5, read_iops: 10, write_iops: 30 }],
      net: [{ iface: 'eth0', rx_bps: 2e6, tx_bps: 1e6, rx_errors: 0, tx_errors: 0 }], temps: [{ sensor: 'k10temp', celsius: 55 }], processes: 210, uptime_sec: 86400 * 3,
    },
  });
  const c = (id: string, name: string, state: string, cpu = 35, extra: object = {}) => ({
    id, name, image: `shop/${name}:1.4`, state, restarts: 0, compose_project: 'shop', compose_service: name, ...(state === 'running' ? { health: 'healthy', started_at: new Date(now - 3_600_000).toISOString() } : {}),
    cpu_pct: state === 'running' ? cpu : 0, mem_used: 3e8, mem_limit: 2e9, mem_pct: 15, net_rx_bps: 5e4, net_tx_bps: 2e4, blk_read_bps: 0, blk_write_bps: 0,
    ...extra,
  });
  const finished = new Date(now - 30 * 60_000).toISOString();
  const ctr = (i: number) => ({
    ...base, event_type: 'METRIC', event_id: randomUUID(), timestamp: new Date(now - (20 - i) * 60_000).toISOString(),
    data: { kind: 'containers', docker_version: '27.1.0', containers: [c('c-api', 'api', 'running'), c('c-cron', 'cron', 'exited', 0, { exit_code: 0, finished_at: finished }), c('c-db', 'db', 'running', 60), c('c-worker', 'worker', 'restarting'),
      c('c-mailer', 'mailer', 'exited', 0, { exit_code: 1, finished_at: finished })] },
  });
  const events = [hb, ...Array.from({ length: 20 }, (_, i) => host(i + 1)), ...Array.from({ length: 20 }, (_, i) => ctr(i + 1))];
  expect((await request.post('/api/v1/ingest/events', { headers: agent, data: { events } })).status()).toBe(202);

  await page.goto(`/infrastructure?project=${project.id}`);
  const row = page.getByRole('link', { name: /web-e2e-1/ });
  await expect(async () => {
    await page.reload();
    await expect(row).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(row).toContainText('ubuntu 24.04');
  await expect(page.getByRole('meter', { name: 'Disk web-e2e-1' })).toHaveAttribute('aria-valuenow', '92');
  await page.screenshot({ path: 'test-results/infrastructure.png', fullPage: true });

  await row.click();
  await expect(page.getByRole('heading', { name: 'web-e2e-1' })).toBeVisible();
  await expect(page.getByText('Online', { exact: true })).toBeVisible();
  await expect(page.getByText('/dev/nvme0n1p1')).toBeVisible();
  await expect(page.getByText('k10temp')).toBeVisible();
  const api = page.getByRole('button', { name: /api shop\/api:1.4/ });
  await expect(api).toContainText('running · healthy');
  // By default: problems first (a crash with exit code 1, a restart loop), then running containers heaviest first;
  // the job that exited cleanly is hidden.
  const rows = page.getByTestId('container-row');
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toContainText('mailer');
  await expect(rows.nth(0)).toContainText('exited (1)');
  await expect(rows.nth(1)).toContainText('worker');
  await expect(rows.nth(1)).toContainText('restarting');
  await expect(rows.nth(2)).toContainText('db');
  await expect(rows.nth(3)).toContainText('api');
  await rows.nth(0).click();
  await expect(page.getByText(/finished .* · exit code 1/)).toBeVisible();
  await rows.nth(0).click();
  await expect(page.getByRole('button', { name: /cron/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Show stopped (1)' }).click();
  await expect(page.getByRole('button', { name: /cron/ })).toContainText('exited (0)');
  await expect(rows).toHaveCount(5);
  await page.reload(); // the choice is remembered
  await expect(page.getByRole('button', { name: /cron/ })).toBeVisible();
  await page.getByRole('button', { name: 'Hide stopped' }).click();
  await expect(page.getByRole('button', { name: /cron/ })).toHaveCount(0);
  await api.click();
  await expect(page.getByText('CPU (100 % = one core)')).toBeVisible();
  await page.waitForTimeout(1500); // chart entry animation, for a complete screenshot
  await page.screenshot({ path: 'test-results/server-detail.png', fullPage: true });
});
