import type { PGlite, Transaction } from '@electric-sql/pglite';
import type { Db, Queryable, SqlParams, SqlRow, SqlValue } from '../src/db.ts';

const NAMED_PARAMETER = /:([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * Rewrites `:name` parameters to PostgreSQL's `$n`. It is deliberately strict, because it is what holds the
 * service's SQL to the rules of the `Db` port (src/db.ts): a `:word` that is not a supplied parameter is an
 * error (which catches `::` casts and colons inside literals), and so is a supplied parameter the SQL never uses.
 */
export function toPositional(sql: string, params: SqlParams): { text: string; values: SqlValue[] } {
  const names: string[] = [];
  const text = sql.replace(NAMED_PARAMETER, (_match, name: string) => {
    if (!Object.hasOwn(params, name)) {
      throw new Error(
        `SQL contains ":${name}", which is neither a supplied parameter nor allowed in the SQL text`,
      );
    }
    let index = names.indexOf(name);
    if (index === -1) index = names.push(name) - 1;
    return `$${index + 1}`;
  });
  const unused = Object.keys(params).filter((name) => !names.includes(name));
  if (unused.length > 0) throw new Error(`Parameters supplied but not used: ${unused.join(', ')}`);
  return { text, values: names.map((name) => params[name] ?? null) };
}

type Executor = Pick<PGlite | Transaction, 'query'>;

/** The `Db` port on an in-process PostgreSQL (PGlite), used only by tests. */
export class PgliteDb implements Db {
  /** Every statement run with parameters, so a test can assert properties of the SQL the service issues. */
  readonly statements: string[] = [];
  private readonly pg: PGlite;

  constructor(pg: PGlite) {
    this.pg = pg;
  }

  query(sql: string, params: SqlParams = {}): Promise<readonly SqlRow[]> {
    return this.run(this.pg, sql, params);
  }

  transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
    return this.pg.transaction((tx) => work({ query: (sql, params = {}) => this.run(tx, sql, params) }));
  }

  private async run(executor: Executor, sql: string, params: SqlParams): Promise<SqlRow[]> {
    const { text, values } = toPositional(sql, params);
    if (values.length > 0) this.statements.push(sql);
    const result = await executor.query<Record<string, unknown>>(text, values);
    return result.rows.map((row) => {
      const checked: Record<string, SqlValue> = {};
      for (const [column, value] of Object.entries(row)) {
        if (
          value !== null &&
          typeof value !== 'string' &&
          typeof value !== 'number' &&
          typeof value !== 'boolean'
        ) {
          // A Date, an object or a bigint here means the query returns a type the Data API would hand back
          // differently. The port's rule is to cast it in SQL.
          throw new Error(`Column ${column} returned a value the Db port does not carry`);
        }
        checked[column] = value;
      }
      return checked;
    });
  }
}
