import { PlatformError, type TenantId } from '@bosun/contracts';
import { z } from 'zod';

/**
 * The registry port. There are exactly two ways in:
 * - `tenant(tenantId, fn)`: a transaction as `bosun_app` with `app.tenant_id` set for that transaction only, so
 *   row-level security confines every statement to the tenant;
 * - `system(fn)`: a transaction as `bosun_system`, which can read a few tables across tenants. Each call site
 *   says why it needs to.
 * The production implementation is `pg.ts`; tests use PGlite with the same migrations.
 */

/** What a query runner must offer: one statement, positional parameters, rows as plain objects. */
export interface QueryRunner {
  query(text: string, params: readonly unknown[]): Promise<readonly Record<string, unknown>[]>;
}

/** Typed access inside one transaction. Every row is parsed with a schema at this boundary. */
export class Sql {
  readonly #runner: QueryRunner;

  constructor(runner: QueryRunner) {
    this.#runner = runner;
  }

  /** Runs a statement and ignores its rows. */
  async exec(text: string, params: readonly unknown[] = []): Promise<number> {
    const rows = await this.#runner.query(text, params);
    return rows.length;
  }

  async many<Schema extends z.ZodType>(
    schema: Schema,
    text: string,
    params: readonly unknown[] = [],
  ): Promise<z.infer<Schema>[]> {
    const rows = await this.#runner.query(text, params);
    return rows.map((row) => parseRow(schema, row));
  }

  async maybe<Schema extends z.ZodType>(
    schema: Schema,
    text: string,
    params: readonly unknown[] = [],
  ): Promise<z.infer<Schema> | undefined> {
    const [row] = await this.many(schema, text, params);
    return row;
  }

  async one<Schema extends z.ZodType>(
    schema: Schema,
    text: string,
    params: readonly unknown[] = [],
  ): Promise<z.infer<Schema>> {
    const row = await this.maybe(schema, text, params);
    if (row === undefined) throw new PlatformError('internal', 'A registry query returned no row.');
    return row;
  }
}

function parseRow<Schema extends z.ZodType>(schema: Schema, row: Record<string, unknown>): z.infer<Schema> {
  const parsed = schema.safeParse(row);
  if (!parsed.success) {
    // The registry is ours, so a row that does not parse is a defect; the message names fields, not values.
    throw new PlatformError('internal', 'A registry row did not have the expected shape.', {
      cause: parsed.error,
      details: { fields: parsed.error.issues.map((issue) => issue.path.join('.')) },
    });
  }
  return parsed.data;
}

export interface Db {
  /** A transaction confined to one tenant by row-level security. */
  tenant<Result>(tenantId: TenantId, fn: (sql: Sql) => Promise<Result>): Promise<Result>;
  /** A transaction with the cross-tenant read grants of `bosun_system`. Use only where no tenant is known yet. */
  system<Result>(fn: (sql: Sql) => Promise<Result>): Promise<Result>;
  /** Readiness: the database answers and the schema is at the latest migration. */
  ping(): Promise<void>;
  close(): Promise<void>;
}

// --- Column helpers ------------------------------------------------------------------------------------------
//
// `pg` returns `bigint` as text and `timestamptz` as `Date`; PGlite returns numbers and dates. These read both.

/** A `timestamptz` as an ISO-8601 UTC string. */
export const isoColumn = z.union([z.date(), z.string()]).transform((value) => new Date(value).toISOString());
export const isoColumnOrNull = isoColumn.nullable();
/** An `integer` or `bigint` column. */
export const intColumn = z.coerce.number().int();
export const intColumnOrNull = z.union([z.null(), z.coerce.number().int()]);
export const textArray = z.array(z.string());

/**
 * Drops the keys whose value is `null` or `undefined`, so that a column that is NULL becomes an absent optional
 * field. The result is untyped on purpose: callers parse it with the contract schema of the record.
 */
export function stripNulls(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([, member]) => member !== null && member !== undefined),
  );
}
