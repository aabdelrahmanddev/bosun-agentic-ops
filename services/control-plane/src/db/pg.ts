import { readFileSync } from 'node:fs';
import { PlatformError, type TenantId } from '@bosun/contracts';
import pg from 'pg';
import { z } from 'zod';
import { type Db, Sql } from './db.ts';
import { currentVersion, latestVersion, type Migration, type MigrationSession, migrate } from './migrate.ts';

/**
 * The registry on Aurora PostgreSQL through `pg`. The connection authenticates with the registry secret
 * (user and password, which the cell stack generates and the task role may read) over TLS verified against the
 * Amazon RDS certificate bundle baked into the image. No IAM auth token: the task role holds no
 * `rds-db:connect` grant.
 */

/** The fields of the secret Aurora's construct generates. */
export const RegistrySecretSchema = z.object({
  host: z.string().min(1),
  port: z.coerce.number().int().min(1).max(65_535),
  username: z.string().min(1),
  password: z.string().min(1),
});
export type RegistrySecret = z.infer<typeof RegistrySecretSchema>;

export interface PgOptions {
  readonly secret: RegistrySecret;
  readonly database: string;
  /** Path of the PEM bundle of the RDS certificate authorities. */
  readonly caBundlePath: string;
  readonly maxConnections?: number;
  /** Statements running longer than this are cancelled by the server. */
  readonly statementTimeoutMs?: number;
}

const APP_ROLE = 'bosun_app';
const SYSTEM_ROLE = 'bosun_system';

export class PgDb implements Db {
  readonly #pool: pg.Pool;
  readonly #migrations: readonly Migration[];

  constructor(options: PgOptions, migrations: readonly Migration[]) {
    this.#migrations = migrations;
    this.#pool = new pg.Pool({
      host: options.secret.host,
      port: options.secret.port,
      user: options.secret.username,
      password: options.secret.password,
      database: options.database,
      max: options.maxConnections ?? 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      statement_timeout: options.statementTimeoutMs ?? 15_000,
      ssl: { ca: readFileSync(options.caBundlePath, 'utf8'), rejectUnauthorized: true },
    });
  }

  async tenant<Result>(tenantId: TenantId, fn: (sql: Sql) => Promise<Result>): Promise<Result> {
    return this.#transaction(async (client) => {
      await client.query(`SET LOCAL ROLE ${APP_ROLE}`);
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    }, fn);
  }

  async system<Result>(fn: (sql: Sql) => Promise<Result>): Promise<Result> {
    return this.#transaction(async (client) => {
      await client.query(`SET LOCAL ROLE ${SYSTEM_ROLE}`);
    }, fn);
  }

  async ping(): Promise<void> {
    const client = await this.#pool.connect();
    try {
      const version = await currentVersion(sessionOf(client));
      if (version < latestVersion(this.#migrations)) {
        throw new PlatformError('internal', 'The registry schema is not at the latest migration.');
      }
    } finally {
      client.release();
    }
  }

  /** Applies pending migrations as the connecting (owner) user, under the advisory lock. */
  async migrate(): Promise<number[]> {
    const client = await this.#pool.connect();
    try {
      return await migrate(sessionOf(client), this.#migrations);
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }

  async #transaction<Result>(
    enter: (client: pg.PoolClient) => Promise<void>,
    fn: (sql: Sql) => Promise<Result>,
  ): Promise<Result> {
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      await enter(client);
      const result = await fn(
        new Sql({
          query: async (text, params) => (await client.query(text, [...params])).rows,
        }),
      );
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

function sessionOf(client: pg.PoolClient): MigrationSession {
  return {
    query: async (text, params = []) => (await client.query(text, [...params])).rows,
    script: async (text) => {
      await client.query(text);
    },
  };
}
