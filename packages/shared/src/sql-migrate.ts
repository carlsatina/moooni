/** Minimal interface satisfied by pg.Pool / pg.PoolClient. Keeps shared free of driver deps. */
export interface SqlClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  release?: () => void;
}
export interface SqlPool extends SqlClient {
  connect(): Promise<SqlClient & { release: () => void }>;
}
export interface SqlMigration {
  name: string;
  sql: string;
}

/**
 * Forward-only SQL migrations for schemas Prisma does not manage (telemetry, ingest).
 * Serialized across processes with an advisory lock so concurrent replicas can start safely.
 */
export async function runSqlMigrations(
  pool: SqlPool,
  namespace: string,
  migrations: SqlMigration[],
): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [`moooni-migrate-${namespace}`]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS moooni_meta; CREATE TABLE IF NOT EXISTS moooni_meta.sql_migrations (
      namespace text NOT NULL, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (namespace, name))`);
    const { rows } = await client.query(
      'SELECT name FROM moooni_meta.sql_migrations WHERE namespace = $1',
      [namespace],
    );
    const done = new Set(rows.map((r) => r.name as string));
    for (const m of migrations) {
      if (done.has(m.name)) continue;
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query('INSERT INTO moooni_meta.sql_migrations (namespace, name) VALUES ($1, $2)', [
          namespace,
          m.name,
        ]);
        await client.query('COMMIT');
        applied.push(m.name);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${namespace}/${m.name} failed: ${(err as Error).message}`, { cause: err });
      }
    }
  } finally {
    await client
      .query('SELECT pg_advisory_unlock(hashtext($1))', [`moooni-migrate-${namespace}`])
      .catch(() => {});
    client.release();
  }
  return applied;
}
