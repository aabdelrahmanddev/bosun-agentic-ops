import type { z } from 'zod';

/**
 * The database port. Two rules keep the RDS Data API implementation and the PGlite test implementation
 * interchangeable, and both are enforced by the test implementation:
 *
 * 1. Parameters are named (`:name`) and scalar. JSON goes in as a string through `CAST(:x AS jsonb)`, timestamps
 *    through `CAST(:x AS timestamptz)`. The SQL text holds no other colon (so no `::` casts), because the two
 *    implementations find parameters by different means.
 * 2. Result columns are text, integer, boolean or null. JSON comes back through `CAST(x AS text)` and timestamps
 *    as epoch milliseconds, so no driver-specific decoding of rich types is involved.
 */
export type SqlValue = string | number | boolean | null;
export type SqlParams = Readonly<Record<string, SqlValue>>;
export type SqlRow = Readonly<Record<string, SqlValue>>;

export interface Queryable {
  query(sql: string, params?: SqlParams): Promise<readonly SqlRow[]>;
}

export interface Db extends Queryable {
  /** Runs `work` in one transaction: commit when it resolves, roll back when it throws. */
  transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T>;
}

/** Rows are external input like any other: every one is parsed before use. */
export async function queryRows<S extends z.ZodType>(
  db: Queryable,
  schema: S,
  sql: string,
  params: SqlParams,
): Promise<z.output<S>[]> {
  const rows = await db.query(sql, params);
  return rows.map((row) => schema.parse(row));
}

/** SQL fragment: a timestamp column as epoch milliseconds (see rule 2 above). */
export const epochMs = (column: string): string => `CAST(EXTRACT(EPOCH FROM ${column}) * 1000 AS bigint)`;

export const isoFromMs = (ms: number): string => new Date(ms).toISOString();
