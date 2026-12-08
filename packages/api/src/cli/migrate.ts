import { PgPoolDb, PgliteDb, migrate, pgPoolConfig } from '../db';
import pg from 'pg';

/** Applies db/migrations/*.sql in order (each in its own transaction). Used by the ECS migration task in AWS. */
const poolConfig = pgPoolConfig(process.env, 1);
const db = poolConfig ? new PgPoolDb(new pg.Pool(poolConfig), {}) : await PgliteDb.create(process.env.PGLITE_DATA_DIR || undefined);
const ran = await migrate(db);
console.log(ran.length ? `applied: ${ran.join(', ')}` : 'database is up to date');
await db.close();
