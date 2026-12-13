import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PlatformError } from '@bosun/contracts';

/**
 * The migration runner. Files `NNNN_name.sql` in `migrations/` are applied in order, each in its own
 * transaction, under a PostgreSQL advisory lock so that two tasks starting at once cannot both apply one. A file
 * that was applied is never applied again, and a file whose content changed after it was applied stops the start:
 * history is append-only.
 */

/** An arbitrary constant: the advisory lock key every control-plane task agrees on. */
export const MIGRATION_LOCK_KEY = 7_245_116_301;

/** What the runner needs from a database session: statements on one connection, in order. */
export interface MigrationSession {
  query(text: string, params?: readonly unknown[]): Promise<readonly Record<string, unknown>[]>;
  /** Runs a script of several statements (a migration file). */
  script(text: string): Promise<void>;
}

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  readonly checksum: string;
}

export function loadMigrations(dir: string): Migration[] {
  return readdirSync(dir)
    .filter((file) => /^\d{4}_[a-z0-9_]+\.sql$/.test(file))
    .sort()
    .map((file) => {
      const sql = readFileSync(join(dir, file), 'utf8');
      return {
        version: Number(file.slice(0, 4)),
        name: file.slice(5, -4),
        sql,
        checksum: createHash('sha256').update(sql).digest('hex'),
      };
    });
}

/** The latest version, which readiness compares the database with. */
export function latestVersion(migrations: readonly Migration[]): number {
  return migrations.reduce((max, migration) => Math.max(max, migration.version), 0);
}

const LEDGER = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version integer PRIMARY KEY,
  name text NOT NULL,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
)`;

/** Applies every pending migration. Returns the versions applied by this call. */
export async function migrate(
  session: MigrationSession,
  migrations: readonly Migration[],
): Promise<number[]> {
  await session.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
  try {
    await session.query(LEDGER);
    const rows = await session.query('SELECT version, checksum FROM schema_migrations');
    const applied = new Map<number, string>();
    for (const row of rows) applied.set(Number(row.version), String(row.checksum));
    const done: number[] = [];
    for (const migration of migrations) {
      const checksum = applied.get(migration.version);
      if (checksum !== undefined) {
        if (checksum !== migration.checksum) {
          throw new PlatformError(
            'internal',
            `Migration ${migration.version} changed after it was applied; add a new migration instead.`,
          );
        }
        continue;
      }
      await session.script(
        `BEGIN;\n${migration.sql}\n;INSERT INTO schema_migrations (version, name, checksum) VALUES (${migration.version}, '${migration.name}', '${migration.checksum}');\nCOMMIT;`,
      );
      done.push(migration.version);
    }
    return done;
  } catch (error) {
    // A failed script leaves the session inside an aborted transaction; end it before releasing the lock.
    await session.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await session.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
  }
}

/** The version the database is at, or 0 before the first migration. */
export async function currentVersion(session: Pick<MigrationSession, 'query'>): Promise<number> {
  const exists = await session.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present");
  if (exists[0]?.present !== true) return 0;
  const rows = await session.query('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations');
  return Number(rows[0]?.version ?? 0);
}
