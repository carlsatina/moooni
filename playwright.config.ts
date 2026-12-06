import { defineConfig } from '@playwright/test';

const PORT = 3950;
const DB = process.env.E2E_DATABASE_URL ?? 'postgresql://localhost:5432/moooni_e2e';

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  retries: 0,
  // Specs share one server and database and run in file order (onboarding performs first-run setup).
  workers: 1,
  fullyParallel: false,
  reporter: [['list']],
  use: { baseURL: `http://localhost:${PORT}`, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: {
    command: 'node tests/e2e/start-server.ts',
    url: `http://localhost:${PORT}/ready`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      NODE_ENV: 'development',
      DATABASE_URL: DB,
      PORT: String(PORT),
      LOG_LEVEL: 'warn',
      WEB_DIST_DIR: 'apps/web/dist',
      INGEST_KEY_CACHE_TTL_MS: '0',
      WORKER_POLL_INTERVAL_MS: '100',
      // The uptime spec runs its target site and webhook receiver on 127.0.0.1; channels need an encryption key.
      UPTIME_ALLOW_CIDRS: '127.0.0.1/32',
      // Lets a spec sign in from its own address (x-forwarded-for), so the per-address login limit is not shared by all specs.
      TRUST_PROXY: 'true',
      MOOONI_ENCRYPTION_KEY: 'ZTJlLW9ubHktZW5jcnlwdGlvbi1rZXktMzItYnl0ZXM=',
    },
  },
});
