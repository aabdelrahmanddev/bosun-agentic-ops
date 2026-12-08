import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { PlatformError, isUuid } from '@platform/core';

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Row = Record<string, any>;

export interface Q {
  q<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T = Row>(sql: string, params?: unknown[]): Promise<T | undefined>;
}

/**
 * The only two ways to touch the database:
 *  - tenant(tenantId, fn): runs as app_user with app.tenant_id set → RLS confines every statement to that tenant.
 *  - system(fn): runs as app_system (an explicit permissive RLS policy on every table, migration 0004). Restricted
 *    to provisioning, queue claiming, webhook resolution and login lookups; every call site is listed in the
 *    system design.
 *  - admin(fn): the connecting (owner) role with no role switch. Migrations bookkeeping only.
 */
export interface Db {
  readonly kind: 'pglite' | 'pg';
  tenant<T>(tenantId: string, fn: (q: Q) => Promise<T>): Promise<T>;
  system<T>(fn: (q: Q) => Promise<T>): Promise<T>;
  admin<T>(fn: (q: Q) => Promise<T>): Promise<T>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

export const j = (v: unknown): string => JSON.stringify(v ?? null);

function assertTenant(tenantId: string) {
  if (!isUuid(tenantId)) throw new PlatformError('UNAUTHENTICATED', 'invalid tenant context');
}

export class PgliteDb implements Db {
  readonly kind = 'pglite' as const;
  constructor(readonly pglite: PGlite) {}

  static async create(dataDir?: string): Promise<PgliteDb> {
    const pgl = dataDir ? new PGlite(dataDir) : new PGlite();
    await pgl.waitReady;
    return new PgliteDb(pgl);
  }

  private wrap(tx: { query: (s: string, p?: unknown[]) => Promise<{ rows: unknown[] }> }): Q {
    return {
      q: async <T>(sql: string, params: unknown[] = []) => (await tx.query(sql, params)).rows as T[],
      one: async <T>(sql: string, params: unknown[] = []) => (await tx.query(sql, params)).rows[0] as T | undefined,
    };
  }

  tenant<T>(tenantId: string, fn: (q: Q) => Promise<T>): Promise<T> {
    assertTenant(tenantId);
    return this.pglite.transaction(async (tx) => {
      await tx.query('set local role app_user');
      await tx.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
      return fn(this.wrap(tx));
    });
  }

  system<T>(fn: (q: Q) => Promise<T>): Promise<T> {
    return this.pglite.transaction(async (tx) => {
      await tx.query('set local role app_system');
      return fn(this.wrap(tx));
    });
  }

  admin<T>(fn: (q: Q) => Promise<T>): Promise<T> {
    return this.pglite.transaction(async (tx) => fn(this.wrap(tx)));
  }

  async exec(sql: string) {
    try {
      await this.pglite.exec(sql);
    } catch (e) {
      await this.pglite.exec('rollback').catch(() => undefined);
      throw e;
    }
  }

  async close() {
    await this.pglite.close();
  }
}

export class PgPoolDb implements Db {
  readonly kind = 'pg' as const;
  constructor(
    private readonly pool: pg.Pool,
    private readonly opts: { tenantRole?: string; systemRole?: string } = { tenantRole: 'app_user', systemRole: 'app_system' },
  ) {}

  private async run<T>(prelude: (c: pg.PoolClient) => Promise<void>, fn: (q: Q) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await prelude(client);
      const q: Q = {
        q: async <R>(sql: string, params: unknown[] = []) => (await client.query(sql, params as any[])).rows as R[],
        one: async <R>(sql: string, params: unknown[] = []) => (await client.query(sql, params as any[])).rows[0] as R | undefined,
      };
      const out = await fn(q);
      await client.query('commit');
      return out;
    } catch (e) {
      await client.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  tenant<T>(tenantId: string, fn: (q: Q) => Promise<T>): Promise<T> {
    assertTenant(tenantId);
    return this.run(async (c) => {
      if (this.opts.tenantRole) await c.query(`set local role ${this.opts.tenantRole}`);
      await c.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
    }, fn);
  }

  system<T>(fn: (q: Q) => Promise<T>): Promise<T> {
    return this.run(async (c) => {
      if (this.opts.systemRole) await c.query(`set local role ${this.opts.systemRole}`);
    }, fn);
  }

  admin<T>(fn: (q: Q) => Promise<T>): Promise<T> {
    return this.run(async () => undefined, fn);
  }

  async exec(sql: string) {
    // One dedicated connection; a failed multi-statement script must not return a connection in an aborted transaction.
    const client = await this.pool.connect();
    try {
      await client.query(sql);
    } catch (e) {
      await client.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async close() {
    await this.pool.end();
  }
}

export function defaultMigrationsDir(): string {
  if (process.env.MIGRATIONS_DIR) return process.env.MIGRATIONS_DIR;
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../db/migrations');
}

const MIGRATION_LOCK = 72_640_001;
const ALREADY_APPLIED = 'MIGRATION_ALREADY_APPLIED';

/**
 * Applies db/migrations/*.sql in name order, each in its own transaction. Safe when several API/worker tasks start
 * at once (ECS rolling deploys): every migration takes a transaction-scoped advisory lock and re-checks
 * schema_migrations under that lock, so exactly one process applies it and the others skip it.
 */
export async function migrate(db: Db, dir = defaultMigrationsDir()): Promise<string[]> {
  try {
    await db.exec('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
  } catch {
    // concurrent "create table if not exists" can collide on the catalog; the other process created it
  }
  const applied = new Set(
    (await db.admin((q) => q.q<{ name: string }>('select name from schema_migrations'))).map((r) => r.name),
  );
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const ran: string[] = [];
  for (const f of files) {
    if (applied.has(f)) continue;
    const name = f.replace(/'/g, "''");
    const sql = await readFile(path.join(dir, f), 'utf8');
    try {
      await db.exec(
        `begin;
select pg_advisory_xact_lock(${MIGRATION_LOCK});
do $$ begin if exists (select 1 from schema_migrations where name = '${name}') then raise exception '${ALREADY_APPLIED}'; end if; end $$;
${sql}
insert into schema_migrations (name) values ('${name}');
commit;`,
      );
      ran.push(f);
    } catch (e) {
      if (String((e as Error).message).includes(ALREADY_APPLIED)) continue;
      throw e;
    }
  }
  return ran;
}

/** snake_case row → camelCase object (shallow; jsonb values untouched). */
export function camel<T = Row>(row: Row | undefined): T {
  if (!row) return row as T;
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) out[k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())] = v;
  return out as T;
}
export const camelAll = <T = Row>(rows: Row[]): T[] => rows.map((r) => camel<T>(r));

/**
 * Postgres pool settings from the environment. DATABASE_URL wins; otherwise DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD
 * (how ECS injects the fields of the Aurora-generated secret). DB_SSL=true verifies the server certificate against
 * the default trust store plus NODE_EXTRA_CA_CERTS (the image adds the Amazon RDS CA bundle).
 */
export function pgPoolConfig(env: NodeJS.ProcessEnv, max: number): pg.PoolConfig | undefined {
  const ssl = env.DB_SSL === 'true' ? { rejectUnauthorized: true } : undefined;
  if (env.DATABASE_URL) return { connectionString: env.DATABASE_URL, max, ssl };
  if (!env.DB_HOST) return undefined;
  return { host: env.DB_HOST, port: Number(env.DB_PORT ?? 5432), database: env.DB_NAME ?? 'platform', user: env.DB_USER, password: env.DB_PASSWORD, max, ssl };
}
