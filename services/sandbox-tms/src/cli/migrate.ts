import { readdir, readFile } from 'node:fs/promises';
import { loadConfig } from '../config.ts';
import { DataApiDb } from '../data-api-db.ts';
import type { Migration } from '../migrations.ts';
import { applyMigrations } from '../migrations.ts';

/**
 * Applies the SQL files in `migrations/` to the stage's Aurora cluster through the Data API.
 * Needs TMS_DB_CLUSTER_ARN, TMS_DB_SECRET_ARN, TMS_DB_NAME and AWS credentials that may use both.
 */
const directory = new URL('../../migrations/', import.meta.url);
const names = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort();
const migrations: Migration[] = await Promise.all(
  names.map(async (name) => ({ name, sql: await readFile(new URL(name, directory), 'utf8') })),
);

const db = DataApiDb.fromConfig(loadConfig(process.env));
const applied = await applyMigrations(db, migrations);
console.log(
  applied.length === 0
    ? `Nothing to apply: ${migrations.length} migration(s) already recorded.`
    : `Applied: ${applied.join(', ')}`,
);
