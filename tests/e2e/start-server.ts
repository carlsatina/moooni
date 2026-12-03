/** Recreates the e2e database, then starts the all-in-one server. Run by Playwright's webServer. */
import pg from 'pg';
import { runAllMigrations } from '../../apps/worker/src/migrate.ts';

const url = process.env.DATABASE_URL!;
const db = new URL(url).pathname.slice(1);
const admin = new pg.Client({ connectionString: Object.assign(new URL(url), { pathname: '/postgres' }).toString() });
await admin.connect();
await admin.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
await admin.query(`CREATE DATABASE "${db}"`);
await admin.end();
await runAllMigrations(url);
await import('../../apps/api/src/main.ts');
