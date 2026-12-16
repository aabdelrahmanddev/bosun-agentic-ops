import { PlatformError, type TenantId } from '@bosun/contracts';
import { PGlite, type Transaction } from '@electric-sql/pglite';
import { type Db, Sql } from '../../src/db/db.ts';
import {
  currentVersion,
  latestVersion,
  loadMigrations,
  type Migration,
  type MigrationSession,
  migrate,
} from '../../src/db/migrate.ts';

/** The registry on PGlite, with the production migrations, roles and row-level security. Tests only. */
export class PgliteDb implements Db {
  readonly pg: PGlite;
  readonly #migrations: readonly Migration[];

  private constructor(pg: PGlite, migrations: readonly Migration[]) {
    this.pg = pg;
    this.#migrations = migrations;
  }

  static async create(migrationsDir: string): Promise<PgliteDb> {
    const pg = new PGlite();
    const db = new PgliteDb(pg, loadMigrations(migrationsDir));
    await migrate(db.session(), db.#migrations);
    return db;
  }

  /** A session as the owning (migrating) user. */
  session(): MigrationSession {
    return {
      query: async (text, params = []) =>
        (await this.pg.query<Record<string, unknown>>(text, [...params])).rows,
      script: async (text) => {
        await this.pg.exec(text);
      },
    };
  }

  async tenant<Result>(tenantId: TenantId, fn: (sql: Sql) => Promise<Result>): Promise<Result> {
    return this.pg.transaction(async (tx) => {
      await tx.query('SET LOCAL ROLE bosun_app');
      await tx.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      return fn(sqlOf(tx));
    });
  }

  async system<Result>(fn: (sql: Sql) => Promise<Result>): Promise<Result> {
    return this.pg.transaction(async (tx) => {
      await tx.query('SET LOCAL ROLE bosun_system');
      return fn(sqlOf(tx));
    });
  }

  async ping(): Promise<void> {
    if ((await currentVersion(this.session())) < latestVersion(this.#migrations)) {
      throw new PlatformError('internal', 'The registry schema is not at the latest migration.');
    }
  }

  async close(): Promise<void> {
    await this.pg.close();
  }
}

function sqlOf(tx: Transaction): Sql {
  return new Sql({
    query: async (text, params) => (await tx.query<Record<string, unknown>>(text, [...params])).rows,
  });
}
