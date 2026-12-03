import pg from 'pg';
import { runAllMigrations } from '../../apps/worker/src/migrate.ts';

/** Recreates the test database schemas and applies all migrations once per run. */
export default async function setup(): Promise<void> {
  const url = process.env.TEST_DATABASE_URL ?? 'postgresql://localhost:5432/moooni_test';
  process.env.TEST_DATABASE_URL = url;
  const u = new URL(url);
  const dbName = u.pathname.slice(1);
  const admin = new pg.Client({
    connectionString: Object.assign(new URL(url), { pathname: '/postgres' }).toString(),
  });
  await admin.connect();
  const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
  if (!exists.rowCount) await admin.query(`CREATE DATABASE "${dbName.replaceAll('"', '')}"`);
  await admin.end();
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  await c.query(
    'DROP SCHEMA IF EXISTS telemetry CASCADE; DROP SCHEMA IF EXISTS ingest CASCADE; DROP SCHEMA IF EXISTS moooni_meta CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;',
  );
  await c.end();
  await runAllMigrations(url);
}
