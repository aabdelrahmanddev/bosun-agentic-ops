import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import type { HandlerDeps } from '../src/handler.ts';
import { createHandler } from '../src/handler.ts';
import { createLogger } from '../src/logger.ts';
import type { Migration } from '../src/migrations.ts';
import { applyMigrations } from '../src/migrations.ts';
import { resetDataset } from '../src/operations/admin-reset.ts';
import type { IdPrefix } from '../src/operations/support.ts';
import { bundledDatasets, bundledSeed } from '../src/seed.ts';
import { PgliteDb } from './pglite-db.ts';

export async function readMigrations(): Promise<Migration[]> {
  const directory = new URL('../migrations/', import.meta.url);
  const names = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort();
  return Promise.all(
    names.map(async (name) => ({ name, sql: await readFile(new URL(name, directory), 'utf8') })),
  );
}

const parseJson = (text: string): unknown => JSON.parse(text);

export type Claims = Readonly<Record<string, unknown>>;

/** Claims as the HTTP API's JWT authorizer passes them for a Cognito client-credentials access token. */
export function token(dataset: string, scopes: readonly string[], clientId = `${dataset}-gateway`): Claims {
  return {
    client_id: clientId,
    sub: clientId,
    token_use: 'access',
    scope: [...scopes, `tms/dataset.${dataset}`].join(' '),
  };
}

export const hanse = token('hanse', ['tms/access']);
export const hanseAdmin = token('hanse', ['tms/access', 'tms/admin'], 'hanse-presenter');
export const northwind = token('northwind', ['tms/access']);
export const northwindAdmin = token('northwind', ['tms/access', 'tms/admin'], 'northwind-presenter');

export interface CallOptions {
  readonly claims?: Claims | undefined;
  readonly body?: unknown;
  readonly query?: Readonly<Record<string, string>>;
}

export interface CallResult {
  readonly status: number;
  /** The parsed JSON body. Tests read fields from it by parsing it with the response schema they expect. */
  readonly body: unknown;
}

export interface Harness {
  readonly pg: PGlite;
  readonly db: PgliteDb;
  /** Log lines written by the handler, one JSON string per request. */
  readonly logLines: string[];
  /** Durations the service asked to sleep for; tests never really wait. */
  readonly sleeps: number[];
  call(method: string, path: string, options?: CallOptions): Promise<CallResult>;
  /** Empties the database, applies the migrations and loads both seeds: the state every test starts from. */
  fresh(): Promise<void>;
  close(): Promise<void>;
}

/** One PGlite instance per test file (it takes about two seconds to start); `fresh()` before each test. */
export async function createHarness(): Promise<Harness> {
  const pg = new PGlite();
  const db = new PgliteDb(pg);
  const logLines: string[] = [];
  const sleeps: number[] = [];
  let nextId = 0;
  let requestNo = 0;

  const newId = (prefix: IdPrefix): string => {
    nextId += 1;
    return `${prefix}_test${String(nextId).padStart(4, '0')}`;
  };

  const deps: HandlerDeps = {
    db,
    newId,
    seedFor: bundledSeed,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: createLogger((line) => {
      logLines.push(line);
    }),
  };
  const handler = createHandler(deps);
  const migrations = await readMigrations();

  return {
    pg,
    db,
    logLines,
    sleeps,
    async call(method, path, options = {}) {
      requestNo += 1;
      const claims = options.claims;
      const result = await handler({
        version: '2.0',
        routeKey: '$default',
        rawPath: path,
        rawQueryString: new URLSearchParams(options.query ?? {}).toString(),
        headers: { 'content-type': 'application/json' },
        ...(options.query === undefined ? {} : { queryStringParameters: options.query }),
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        isBase64Encoded: false,
        requestContext: {
          requestId: `req-${requestNo}`,
          stage: '$default',
          http: { method, path },
          ...(claims === undefined ? {} : { authorizer: { jwt: { claims, scopes: null } } }),
        },
      });
      return {
        status: result.statusCode ?? 0,
        body: result.body === undefined || result.body === '' ? undefined : parseJson(result.body),
      };
    },
    async fresh() {
      // The append-only trigger rules out emptying the change log, so the whole schema is rebuilt instead.
      await pg.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
      await applyMigrations(db, migrations);
      for (const dataset of bundledDatasets()) {
        await resetDataset(db, { dataset, actor: 'test-setup', newId }, bundledSeed(dataset));
      }
      db.statements.length = 0;
      logLines.length = 0;
      sleeps.length = 0;
    },
    close: () => pg.close(),
  };
}

/** Number of rows matching a condition, straight from the database, for assertions about what was stored. */
export async function count(harness: Harness, table: string, where = 'TRUE'): Promise<number> {
  const result = await harness.pg.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${table} WHERE ${where}`,
  );
  return result.rows[0]?.n ?? 0;
}

export const DEMO_SHIPMENT = 'HF-SEA-10023';
