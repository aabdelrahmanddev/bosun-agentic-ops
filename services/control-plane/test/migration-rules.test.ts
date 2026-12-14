import { describe, expect, it } from 'vitest';
import { loadMigrations } from '../src/db/migrate.ts';
import { assets } from './support/harness.ts';

/**
 * Expand, then contract. During a rolling deploy the previous image runs against the new schema, and an image
 * rollback runs it there for good, so a migration may only add what the new image needs. Dropping, renaming or
 * retyping something an earlier image reads (the contract step) waits for a later release that no longer reads it,
 * and the file says so in a `-- contract: <release that stopped reading the old shape>; <why it is safe>` line.
 */

const CONTRACTING: readonly { readonly name: string; readonly pattern: RegExp }[] = [
  { name: 'DROP COLUMN', pattern: /\bDROP\s+COLUMN\b/i },
  { name: 'DROP TABLE', pattern: /\bDROP\s+TABLE\b/i },
  { name: 'RENAME COLUMN', pattern: /\bRENAME\s+(?!CONSTRAINT\b|TO\b)(?:COLUMN\s+)?(?:"[^"]+"|\w+)\s+TO\b/i },
  { name: 'RENAME TO', pattern: /\bRENAME\s+TO\b/i },
  {
    name: 'ALTER COLUMN … TYPE',
    pattern: /\bALTER\s+(?:COLUMN\s+)?(?:"[^"]+"|\w+)\s+(?:SET\s+DATA\s+)?TYPE\b/i,
  },
];

/** The statements of a migration without its comments, so that prose about a DROP does not count as one. */
function statements(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

/** The contracting statements a migration makes. */
function contractingStatements(sql: string): string[] {
  const code = statements(sql);
  return CONTRACTING.filter((rule) => rule.pattern.test(code)).map((rule) => rule.name);
}

/** The `-- contract:` line, when it names a release and a reason. */
function contractNote(sql: string): string | undefined {
  const match = /^--\s*contract:\s*([^;\n]*\S[^;\n]*);\s*(\S[^\n]*)$/im.exec(sql);
  return match === null ? undefined : match[0];
}

describe('expand-then-contract migrations', () => {
  it('finds contracting statements, and not prose about them', () => {
    expect(contractingStatements('ALTER TABLE t ADD COLUMN c text;')).toEqual([]);
    expect(contractingStatements('-- never DROP COLUMN here\nALTER TABLE t ADD COLUMN c text;')).toEqual([]);
    expect(contractingStatements('/* RENAME TO later */ CREATE INDEX i ON t (c);')).toEqual([]);
    expect(contractingStatements('ALTER TABLE t RENAME CONSTRAINT a TO b;')).toEqual([]);
    expect(contractingStatements('ALTER TABLE t DROP COLUMN c;')).toEqual(['DROP COLUMN']);
    expect(contractingStatements('DROP TABLE IF EXISTS t;')).toEqual(['DROP TABLE']);
    expect(contractingStatements('ALTER TABLE t RENAME COLUMN a TO b;')).toEqual(['RENAME COLUMN']);
    expect(contractingStatements('ALTER TABLE t RENAME a TO b;')).toEqual(['RENAME COLUMN']);
    expect(contractingStatements('ALTER TABLE t RENAME TO u;')).toEqual(['RENAME TO']);
    expect(contractingStatements('ALTER TABLE t ALTER COLUMN a TYPE bigint;')).toEqual([
      'ALTER COLUMN … TYPE',
    ]);
    expect(contractingStatements('ALTER TABLE t ALTER COLUMN a SET DATA TYPE bigint;')).toEqual([
      'ALTER COLUMN … TYPE',
    ]);
    expect(contractingStatements('ALTER TABLE t ALTER COLUMN a SET NOT NULL;')).toEqual([]);
  });

  it('accepts a contract note only with a release and a reason', () => {
    expect(
      contractNote('-- contract: release 2027.02; nothing reads webhooks.secret since then'),
    ).toBeDefined();
    expect(
      contractNote('-- contract: before the first deploy; no stage has run an earlier image'),
    ).toBeDefined();
    expect(contractNote('-- contract: because')).toBeUndefined();
    expect(contractNote('-- contract: ; no release named')).toBeUndefined();
    expect(contractNote('SELECT 1; -- contract: release 3; trailing, not a line of its own')).toBeUndefined();
  });

  it('lets no migration drop, rename or retype without a contract note', () => {
    const offending = loadMigrations(assets.migrations)
      .map((migration) => ({
        file: `${String(migration.version).padStart(4, '0')}_${migration.name}.sql`,
        contracting: contractingStatements(migration.sql),
        note: contractNote(migration.sql),
      }))
      .filter((migration) => migration.contracting.length > 0 && migration.note === undefined)
      .map((migration) => `${migration.file}: ${migration.contracting.join(', ')}`);
    expect(offending).toEqual([]);
  });

  it('knows which migrations contract today: the two that precede the first deploy', () => {
    const contracting = loadMigrations(assets.migrations)
      .filter((migration) => contractingStatements(migration.sql).length > 0)
      .map((migration) => migration.version);
    expect(contracting).toEqual([3, 4]);
  });
});
