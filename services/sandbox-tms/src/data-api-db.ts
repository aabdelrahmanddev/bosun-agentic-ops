import { setTimeout as delay } from 'node:timers/promises';
import type {
  BeginTransactionCommandInput,
  BeginTransactionCommandOutput,
  CommitTransactionCommandInput,
  ExecuteStatementCommandInput,
  ExecuteStatementCommandOutput,
  Field,
  RollbackTransactionCommandInput,
  SqlParameter,
} from '@aws-sdk/client-rds-data';
import {
  BeginTransactionCommand,
  CommitTransactionCommand,
  DatabaseResumingException,
  ExecuteStatementCommand,
  RDSDataClient,
  RollbackTransactionCommand,
} from '@aws-sdk/client-rds-data';
import type { Config } from './config.ts';
import type { Db, Queryable, SqlParams, SqlRow, SqlValue } from './db.ts';

/** The four Data API calls this service makes. Each takes the signal that enforces its timeout. */
export interface DataApiTransport {
  execute(input: ExecuteStatementCommandInput, signal: AbortSignal): Promise<ExecuteStatementCommandOutput>;
  begin(input: BeginTransactionCommandInput, signal: AbortSignal): Promise<BeginTransactionCommandOutput>;
  commit(input: CommitTransactionCommandInput, signal: AbortSignal): Promise<void>;
  rollback(input: RollbackTransactionCommandInput, signal: AbortSignal): Promise<void>;
}

export function sdkTransport(client: RDSDataClient): DataApiTransport {
  return {
    execute: (input, abortSignal) => client.send(new ExecuteStatementCommand(input), { abortSignal }),
    begin: (input, abortSignal) => client.send(new BeginTransactionCommand(input), { abortSignal }),
    commit: async (input, abortSignal) => {
      await client.send(new CommitTransactionCommand(input), { abortSignal });
    },
    rollback: async (input, abortSignal) => {
      await client.send(new RollbackTransactionCommand(input), { abortSignal });
    },
  };
}

export interface DataApiDbOptions {
  /** Client-side limit for every single Data API call. */
  readonly callTimeoutMs?: number;
  /** How often a call is repeated while Aurora resumes from an automatic pause, and the wait between tries. */
  readonly resumeAttempts?: number;
  readonly resumeDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Maps one port value to a Data API parameter. The Data API has no untyped value, so the JS type decides. */
export function toSqlParameter(name: string, value: SqlValue): SqlParameter {
  if (value === null) return { name, value: { isNull: true } };
  if (typeof value === 'string') return { name, value: { stringValue: value } };
  if (typeof value === 'boolean') return { name, value: { booleanValue: value } };
  if (Number.isSafeInteger(value)) return { name, value: { longValue: value } };
  if (Number.isFinite(value) && !Number.isInteger(value)) return { name, value: { doubleValue: value } };
  throw new Error(`Parameter ${name} is not a number the database can store exactly`);
}

function fromField(field: Field, column: string): SqlValue {
  if (field.isNull === true) return null;
  if (field.stringValue !== undefined) return field.stringValue;
  if (field.longValue !== undefined) return field.longValue;
  if (field.booleanValue !== undefined) return field.booleanValue;
  if (field.doubleValue !== undefined) return field.doubleValue;
  // Arrays and blobs are outside the port's contract (see db.ts); a query that returns one is a bug here.
  throw new Error(`Column ${column} has a type the Db port does not carry`);
}

/** Turns a Data API result into rows keyed by column label. Statements without a result set give no rows. */
export function toRows(output: ExecuteStatementCommandOutput): SqlRow[] {
  const records = output.records ?? [];
  if (records.length === 0) return [];
  const columns = (output.columnMetadata ?? []).map((column) => column.label ?? column.name);
  return records.map((record) => {
    const row: Record<string, SqlValue> = {};
    record.forEach((field, index) => {
      const column = columns[index];
      if (column === undefined) throw new Error(`Result column ${index} has no name`);
      row[column] = fromField(field, column);
    });
    return row;
  });
}

/**
 * The `Db` port on the RDS Data API: no connection, no VPC attachment, one HTTPS call per statement.
 *
 * A transaction is a Data API transaction id passed with each statement. Every call carries its own timeout.
 * Only two calls are repeated, and only on `DatabaseResumingException`: starting a transaction and a statement
 * outside one. That exception means Aurora was paused and ran nothing, so the repeat cannot apply anything
 * twice. No statement inside a transaction is ever repeated.
 */
export class DataApiDb implements Db {
  private readonly transport: DataApiTransport;
  private readonly target: { readonly resourceArn: string; readonly secretArn: string };
  private readonly database: string;
  private readonly callTimeoutMs: number;
  private readonly resumeAttempts: number;
  private readonly resumeDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    transport: DataApiTransport,
    config: Pick<Config, 'clusterArn' | 'secretArn' | 'database'>,
    options: DataApiDbOptions = {},
  ) {
    this.transport = transport;
    this.target = { resourceArn: config.clusterArn, secretArn: config.secretArn };
    this.database = config.database;
    this.callTimeoutMs = options.callTimeoutMs ?? 10_000;
    this.resumeAttempts = options.resumeAttempts ?? 6;
    this.resumeDelayMs = options.resumeDelayMs ?? 3_000;
    this.sleep = options.sleep ?? ((ms) => delay(ms));
  }

  static fromConfig(config: Config, options: DataApiDbOptions = {}): DataApiDb {
    return new DataApiDb(sdkTransport(new RDSDataClient({ region: config.region })), config, options);
  }

  query(sql: string, params: SqlParams = {}): Promise<readonly SqlRow[]> {
    return this.whileResuming(() => this.execute(sql, params, undefined));
  }

  async transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
    const begun = await this.whileResuming(() =>
      this.transport.begin({ ...this.target, database: this.database }, this.deadline()),
    );
    const transactionId = begun.transactionId;
    if (transactionId === undefined) throw new Error('The Data API started a transaction without an id');

    try {
      const result = await work({ query: (sql, params = {}) => this.execute(sql, params, transactionId) });
      await this.transport.commit({ ...this.target, transactionId }, this.deadline());
      return result;
    } catch (error) {
      // Also reached when the commit itself failed or timed out. If the commit did happen the rollback finds
      // no transaction and fails, which is ignored; if it did not, this releases the row locks at once instead
      // of after the Data API's idle timeout.
      await this.transport
        .rollback({ ...this.target, transactionId }, this.deadline())
        .catch(() => undefined);
      throw error;
    }
  }

  private async execute(
    sql: string,
    params: SqlParams,
    transactionId: string | undefined,
  ): Promise<SqlRow[]> {
    const output = await this.transport.execute(
      {
        ...this.target,
        database: this.database,
        sql,
        parameters: Object.entries(params).map(([name, value]) => toSqlParameter(name, value)),
        includeResultMetadata: true,
        ...(transactionId === undefined ? {} : { transactionId }),
      },
      this.deadline(),
    );
    return toRows(output);
  }

  private deadline(): AbortSignal {
    return AbortSignal.timeout(this.callTimeoutMs);
  }

  private async whileResuming<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await call();
      } catch (error) {
        if (!(error instanceof DatabaseResumingException) || attempt >= this.resumeAttempts) throw error;
        await this.sleep(this.resumeDelayMs);
      }
    }
  }
}
