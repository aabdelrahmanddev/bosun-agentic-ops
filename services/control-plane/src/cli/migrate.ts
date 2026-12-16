import { openRegistry } from '../db/connect.ts';
import { registryEnv } from './registry-env.ts';

/**
 * `node dist/migrate.mjs`: applies pending registry migrations and exits. The service does the same at start;
 * this entry is for a one-off task (`BOSUN_REGISTRY_MIGRATE_COMMAND`) and for local use.
 */
const env = registryEnv(process.env);
const db = await openRegistry({ ...env, maxConnections: 1 });
try {
  const applied = await db.migrate();
  console.log(
    applied.length === 0 ? 'The registry is up to date.' : `Applied migrations: ${applied.join(', ')}.`,
  );
} finally {
  await db.close();
}
