import type { ExecuteStatementCommandInput, ExecuteStatementCommandOutput } from '@aws-sdk/client-rds-data';
import { DatabaseResumingException } from '@aws-sdk/client-rds-data';
import { describe, expect, it } from 'vitest';
import type { DataApiTransport } from '../src/data-api-db.ts';
import { DataApiDb, toRows, toSqlParameter } from '../src/data-api-db.ts';

/**
 * Unit tests of the adapter's own logic: parameter and result mapping, the transaction protocol, timeouts and
 * the retry while Aurora resumes. The transport is a recording fake, so nothing here says anything about how
 * the real Data API behaves; that is what the deployed stage's integration run is for.
 */

const config = {
  clusterArn: 'arn:aws:rds:us-east-1:111122223333:cluster:sandbox-tms',
  secretArn: 'arn:aws:secretsmanager:us-east-1:111122223333:secret:sandbox-tms-db',
  database: 'tms',
};

type Call =
  | { readonly kind: 'execute'; readonly input: ExecuteStatementCommandInput; readonly signal: AbortSignal }
  | { readonly kind: 'begin' | 'commit' | 'rollback'; readonly transactionId: string | undefined };

interface FakeOptions {
  readonly execute?: (
    input: ExecuteStatementCommandInput,
    signal: AbortSignal,
  ) => Promise<ExecuteStatementCommandOutput>;
  readonly begin?: () => Promise<string | undefined>;
  readonly commit?: () => Promise<void>;
  readonly rollback?: () => Promise<void>;
}

function fakeTransport(options: FakeOptions = {}): { transport: DataApiTransport; calls: Call[] } {
  const calls: Call[] = [];
  const transport: DataApiTransport = {
    execute: async (input, signal) => {
      calls.push({ kind: 'execute', input, signal });
      return options.execute === undefined ? { $metadata: {} } : options.execute(input, signal);
    },
    begin: async () => {
      const transactionId = options.begin === undefined ? 'tx-1' : await options.begin();
      calls.push({ kind: 'begin', transactionId });
      return { $metadata: {}, ...(transactionId === undefined ? {} : { transactionId }) };
    },
    commit: async (input) => {
      calls.push({ kind: 'commit', transactionId: input.transactionId });
      await options.commit?.();
    },
    rollback: async (input) => {
      calls.push({ kind: 'rollback', transactionId: input.transactionId });
      await options.rollback?.();
    },
  };
  return { transport, calls };
}

const resuming = () => new DatabaseResumingException({ message: 'The database is resuming', $metadata: {} });

describe('parameter mapping', () => {
  it('maps each JavaScript type to the Data API field of the same meaning', () => {
    expect(toSqlParameter('a', 'text')).toEqual({ name: 'a', value: { stringValue: 'text' } });
    expect(toSqlParameter('b', 18000)).toEqual({ name: 'b', value: { longValue: 18000 } });
    expect(toSqlParameter('c', true)).toEqual({ name: 'c', value: { booleanValue: true } });
    expect(toSqlParameter('d', null)).toEqual({ name: 'd', value: { isNull: true } });
    expect(toSqlParameter('e', 0.5)).toEqual({ name: 'e', value: { doubleValue: 0.5 } });
    expect(toSqlParameter('f', '')).toEqual({ name: 'f', value: { stringValue: '' } });
    expect(toSqlParameter('g', 0)).toEqual({ name: 'g', value: { longValue: 0 } });
  });

  it('refuses numbers that cannot be stored exactly', () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60]) {
      expect(() => toSqlParameter('n', value)).toThrow(/can store exactly/);
    }
  });

  it('sends named parameters, the target and the database with every statement', async () => {
    const { transport, calls } = fakeTransport();
    const db = new DataApiDb(transport, config);
    await db.query('SELECT 1 FROM shipments WHERE dataset = :dataset AND reference = :reference', {
      dataset: 'hanse',
      reference: 'HF-SEA-10023',
    });
    const call = calls[0];
    if (call?.kind !== 'execute') throw new Error('expected one execute call');
    expect(call.input).toEqual({
      resourceArn: config.clusterArn,
      secretArn: config.secretArn,
      database: 'tms',
      sql: 'SELECT 1 FROM shipments WHERE dataset = :dataset AND reference = :reference',
      parameters: [
        { name: 'dataset', value: { stringValue: 'hanse' } },
        { name: 'reference', value: { stringValue: 'HF-SEA-10023' } },
      ],
      includeResultMetadata: true,
    });
  });
});

describe('result mapping', () => {
  it('builds rows keyed by column label from fields and metadata', () => {
    const rows = toRows({
      $metadata: {},
      columnMetadata: [
        { label: 'reference' },
        { label: 'declared_kg' },
        { name: 'corrected_kg' },
        { label: 'ok' },
      ],
      records: [
        [{ stringValue: 'HF-SEA-10023' }, { longValue: 6400 }, { isNull: true }, { booleanValue: false }],
        [{ stringValue: '' }, { longValue: 0 }, { longValue: 6930 }, { booleanValue: true }],
      ],
    });
    expect(rows).toEqual([
      { reference: 'HF-SEA-10023', declared_kg: 6400, corrected_kg: null, ok: false },
      { reference: '', declared_kg: 0, corrected_kg: 6930, ok: true },
    ]);
  });

  it('gives no rows for a statement without a result set', () => {
    expect(toRows({ $metadata: {}, numberOfRecordsUpdated: 1 })).toEqual([]);
  });

  it('refuses a column type the port does not carry, and a column without a name', () => {
    expect(() =>
      toRows({
        $metadata: {},
        columnMetadata: [{ label: 'evidence' }],
        records: [[{ arrayValue: { stringValues: ['a'] } }]],
      }),
    ).toThrow(/evidence/);
    expect(() => toRows({ $metadata: {}, columnMetadata: [], records: [[{ longValue: 1 }]] })).toThrow(
      /no name/,
    );
  });
});

describe('transactions', () => {
  it('begins, passes the transaction id with every statement, and commits', async () => {
    const { transport, calls } = fakeTransport();
    const db = new DataApiDb(transport, config);
    const result = await db.transaction(async (tx) => {
      await tx.query('UPDATE containers SET corrected_kg = :kg', { kg: 6930 });
      await tx.query('INSERT INTO change_log (id) VALUES (:id)', { id: 'log_1' });
      return 'done';
    });

    expect(result).toBe('done');
    expect(calls.map((call) => call.kind)).toEqual(['begin', 'execute', 'execute', 'commit']);
    for (const call of calls) {
      expect(call.kind === 'execute' ? call.input.transactionId : call.transactionId).toBe('tx-1');
    }
  });

  it('rolls back and rethrows when the work fails, without committing', async () => {
    const { transport, calls } = fakeTransport();
    const db = new DataApiDb(transport, config);
    await expect(
      db.transaction(async (tx) => {
        await tx.query('SELECT 1');
        throw new Error('declared weight mismatch');
      }),
    ).rejects.toThrow('declared weight mismatch');
    expect(calls.map((call) => call.kind)).toEqual(['begin', 'execute', 'rollback']);
  });

  it('reports the original error even when the rollback fails too', async () => {
    const { transport } = fakeTransport({
      rollback: () => Promise.reject(new Error('transaction not found')),
    });
    const db = new DataApiDb(transport, config);
    await expect(db.transaction(() => Promise.reject(new Error('first failure')))).rejects.toThrow(
      'first failure',
    );
  });

  it('tries to roll back after a failed commit, and reports the commit failure', async () => {
    const { transport, calls } = fakeTransport({
      commit: () => Promise.reject(new Error('commit timed out')),
    });
    const db = new DataApiDb(transport, config);
    await expect(db.transaction(() => Promise.resolve(1))).rejects.toThrow('commit timed out');
    expect(calls.map((call) => call.kind)).toEqual(['begin', 'commit', 'rollback']);
  });

  it('fails when the Data API returns no transaction id', async () => {
    const { transport } = fakeTransport({ begin: () => Promise.resolve(undefined) });
    const db = new DataApiDb(transport, config);
    await expect(db.transaction(() => Promise.resolve(1))).rejects.toThrow(/without an id/);
  });
});

describe('timeouts', () => {
  it('gives every call its own signal, which aborts after the call timeout', async () => {
    const { transport, calls } = fakeTransport({
      execute: (_input, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    });
    const db = new DataApiDb(transport, config, { callTimeoutMs: 20 });

    await expect(db.query('SELECT pg_sleep(60)')).rejects.toMatchObject({ name: 'TimeoutError' });
    const call = calls[0];
    expect(call?.kind === 'execute' && call.signal.aborted).toBe(true);
  });

  it('passes a live signal to every statement of a transaction', async () => {
    const { transport, calls } = fakeTransport();
    const db = new DataApiDb(transport, config);
    await db.transaction(async (tx) => {
      await tx.query('SELECT 1');
      await tx.query('SELECT 2');
    });
    const signals = calls.flatMap((call) => (call.kind === 'execute' ? [call.signal] : []));
    expect(signals).toHaveLength(2);
    expect(signals[0]).not.toBe(signals[1]);
    expect(signals.every((signal) => signal instanceof AbortSignal && !signal.aborted)).toBe(true);
  });
});

describe('Aurora resuming from an automatic pause', () => {
  it('repeats a statement outside a transaction until the database answers', async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const { transport } = fakeTransport({
      execute: () => {
        attempts += 1;
        return attempts < 3
          ? Promise.reject(resuming())
          : Promise.resolve({
              $metadata: {},
              columnMetadata: [{ label: 'n' }],
              records: [[{ longValue: 1 }]],
            });
      },
    });
    const db = new DataApiDb(transport, config, {
      resumeDelayMs: 3000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(await db.query('SELECT 1 AS n')).toEqual([{ n: 1 }]);
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([3000, 3000]);
  });

  it('repeats the start of a transaction, but never a statement inside one', async () => {
    let begins = 0;
    let executes = 0;
    const { transport, calls } = fakeTransport({
      begin: () => {
        begins += 1;
        return begins === 1 ? Promise.reject(resuming()) : Promise.resolve('tx-2');
      },
      execute: () => {
        executes += 1;
        return Promise.reject(resuming());
      },
    });
    const db = new DataApiDb(transport, config, { sleep: () => Promise.resolve() });

    await expect(
      db.transaction((tx) => tx.query('UPDATE containers SET corrected_kg = 1')),
    ).rejects.toBeInstanceOf(DatabaseResumingException);
    expect(begins).toBe(2);
    expect(executes).toBe(1);
    expect(calls.at(-1)?.kind).toBe('rollback');
  });

  it('gives up after the configured number of attempts, and does not repeat other errors', async () => {
    let attempts = 0;
    const always = fakeTransport({
      execute: () => {
        attempts += 1;
        return Promise.reject(resuming());
      },
    });
    const db = new DataApiDb(always.transport, config, { resumeAttempts: 4, sleep: () => Promise.resolve() });
    await expect(db.query('SELECT 1')).rejects.toBeInstanceOf(DatabaseResumingException);
    expect(attempts).toBe(4);

    let others = 0;
    const failing = fakeTransport({
      execute: () => {
        others += 1;
        return Promise.reject(new Error('syntax error'));
      },
    });
    await expect(new DataApiDb(failing.transport, config).query('SELEC 1')).rejects.toThrow('syntax error');
    expect(others).toBe(1);
  });
});
