import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigrations, splitStatements } from '../src/migrations.ts';
import { readMigrations } from './helpers.ts';
import { PgliteDb, toPositional } from './pglite-db.ts';

describe('splitStatements', () => {
  it('splits on semicolons and drops comments and blank statements', () => {
    const sql = `
      -- a comment; with a semicolon
      CREATE TABLE a (x int);  /* block; comment */
      CREATE TABLE b (y int)
      ;;
    `;
    expect(splitStatements(sql)).toEqual(['CREATE TABLE a (x int)', 'CREATE TABLE b (y int)']);
  });

  it('keeps semicolons inside string literals, quoted identifiers and dollar-quoted bodies', () => {
    const body = `CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'no; never';
END;
$$`;
    const sql = `INSERT INTO t VALUES ('a;b', 'it''s; fine'); CREATE TABLE "odd;name" (x int); ${body}; SELECT $tag$ x; y $tag$;`;
    expect(splitStatements(sql)).toEqual([
      "INSERT INTO t VALUES ('a;b', 'it''s; fine')",
      'CREATE TABLE "odd;name" (x int)',
      body,
      'SELECT $tag$ x; y $tag$',
    ]);
  });

  it('does not let a comment marker inside a literal swallow the rest of the line', () => {
    expect(splitStatements("SELECT '-- not a comment'; SELECT 2")).toEqual([
      "SELECT '-- not a comment'",
      'SELECT 2',
    ]);
  });

  it('handles a comment on the last line without a line break', () => {
    expect(splitStatements('SELECT 1; -- trailing')).toEqual(['SELECT 1']);
  });
});

describe('the migration files', () => {
  it('reach the database as single statements with no colon in them', async () => {
    // The Data API runs one statement per call and reads a colon as the start of a named parameter.
    const migrations = await readMigrations();
    expect(migrations.map((migration) => migration.name)).toEqual(['0001_init.sql']);
    for (const migration of migrations) {
      const statements = splitStatements(migration.sql);
      expect(statements.length).toBeGreaterThan(10);
      expect(statements.filter((statement) => statement.includes(':'))).toEqual([]);
    }
  });
});

describe('applyMigrations', () => {
  let pg: PGlite;
  let db: PgliteDb;
  beforeAll(() => {
    pg = new PGlite();
    db = new PgliteDb(pg);
  });
  afterAll(() => pg.close());

  // PGlite applies the whole schema twice here; on a loaded machine that takes longer than the default 5 s.
  it('applies in name order, records each migration, and does nothing on a second run', async () => {
    const migrations = await readMigrations();
    const extra = {
      name: '0002_extra.sql',
      sql: 'CREATE TABLE extra (dataset text NOT NULL); CREATE INDEX extra_i ON extra (dataset);',
    };

    expect(await applyMigrations(db, [extra, ...migrations])).toEqual(['0001_init.sql', '0002_extra.sql']);
    expect(await applyMigrations(db, [extra, ...migrations])).toEqual([]);

    const recorded = await pg.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name');
    expect(recorded.rows.map((row) => row.name)).toEqual(['0001_init.sql', '0002_extra.sql']);
  }, 60_000);

  it('applies a migration completely or not at all', async () => {
    const broken = {
      name: '0003_broken.sql',
      sql: 'CREATE TABLE half_done (dataset text); CREATE TABLE half_done (dataset text);',
    };
    await expect(applyMigrations(db, [broken])).rejects.toThrow(/already exists/);

    const tables = await pg.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'half_done'");
    expect(tables.rows).toEqual([]);
    const recorded = await pg.query("SELECT 1 FROM schema_migrations WHERE name = '0003_broken.sql'");
    expect(recorded.rows).toEqual([]);
  });
});

describe('the test database adapter holds SQL to the rules of the port', () => {
  it('rewrites named parameters, reusing the position of a repeated name', () => {
    expect(toPositional('SELECT :a, :b, :a', { a: 1, b: 'x' })).toEqual({
      text: 'SELECT $1, $2, $1',
      values: [1, 'x'],
    });
  });

  it('rejects a cast written with two colons, a colon inside a literal, and an unused parameter', () => {
    expect(() => toPositional('SELECT :a::text', { a: 1 })).toThrow(/":text"/);
    expect(() => toPositional("SELECT to_char(now(), 'HH24:MI')", {})).toThrow(/":MI"/);
    expect(() => toPositional('SELECT 1', { a: 1 })).toThrow(/not used/);
  });
});
