import { z } from 'zod';
import type { Db } from './db.ts';
import { queryRows } from './db.ts';

export interface Migration {
  /** File name, for example `0001_init.sql`. Migrations are applied in name order. */
  readonly name: string;
  readonly sql: string;
}

/**
 * Splits a migration file into single statements, because the Data API runs one statement per call.
 * Semicolons inside quoted strings, quoted identifiers, dollar-quoted bodies and comments do not end a
 * statement. Comments are dropped so that nothing but SQL reaches the database.
 */
export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let i = 0;

  const flush = (): void => {
    const statement = current.trim();
    if (statement.length > 0) statements.push(statement);
    current = '';
  };

  /** Position just after the next `terminator` at or after `from`, or the end of the text. */
  const after = (terminator: string, from: number): number => {
    const found = sql.indexOf(terminator, from);
    return found === -1 ? sql.length : found + terminator.length;
  };

  /** Copies the quoted span that starts at `i` and ends with the next `terminator` after its opening. */
  const copyQuoted = (opening: string, terminator: string): void => {
    const stop = after(terminator, i + opening.length);
    current += sql.slice(i, stop);
    i = stop;
  };

  const dollarTag = /\$[A-Za-z_]*\$/y;

  while (i < sql.length) {
    const char = sql.charAt(i);
    if (sql.startsWith('--', i)) {
      // Stops before the line break, which stays so the words around the comment do not run together.
      const lineEnd = sql.indexOf('\n', i);
      i = lineEnd === -1 ? sql.length : lineEnd;
    } else if (sql.startsWith('/*', i)) {
      i = after('*/', i + 2);
    } else if (char === "'" || char === '"') {
      // A doubled quote inside a literal ends one span and starts the next, which copies correctly.
      copyQuoted(char, char);
    } else if (char === '$') {
      dollarTag.lastIndex = i;
      const tag = dollarTag.exec(sql)?.[0];
      if (tag === undefined) {
        current += char;
        i += 1;
      } else {
        copyQuoted(tag, tag);
      }
    } else if (char === ';') {
      flush();
      i += 1;
    } else {
      current += char;
      i += 1;
    }
  }
  flush();
  return statements;
}

const AppliedRowSchema = z.object({ name: z.string() });

/**
 * Applies the migrations that are not yet recorded, each in its own transaction together with its record, and
 * returns the names it applied. Safe to run twice and safe to run concurrently: the table lock makes a second
 * runner wait and then find the record.
 */
export async function applyMigrations(db: Db, migrations: readonly Migration[]): Promise<string[]> {
  await db.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       name       text        PRIMARY KEY,
       applied_at timestamptz NOT NULL DEFAULT now()
     )`,
  );

  const ordered = [...migrations].sort((a, b) => a.name.localeCompare(b.name));
  const applied: string[] = [];
  for (const migration of ordered) {
    const didApply = await db.transaction(async (tx) => {
      await tx.query('LOCK TABLE schema_migrations IN EXCLUSIVE MODE');
      const existing = await queryRows(
        tx,
        AppliedRowSchema,
        'SELECT name FROM schema_migrations WHERE name = :name',
        { name: migration.name },
      );
      if (existing.length > 0) return false;
      for (const statement of splitStatements(migration.sql)) {
        await tx.query(statement);
      }
      await tx.query('INSERT INTO schema_migrations (name) VALUES (:name)', { name: migration.name });
      return true;
    });
    if (didApply) applied.push(migration.name);
  }
  return applied;
}
