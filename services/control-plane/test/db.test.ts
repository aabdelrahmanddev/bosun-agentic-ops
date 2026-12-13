import { TenantIdSchema } from '@bosun/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadMigrations, migrate } from '../src/db/migrate.ts';
import { assets } from './support/harness.ts';
import { PgliteDb } from './support/pglite-db.ts';

const APPEND_ONLY = [
  'run_events',
  'policy_decisions',
  'audit_pointers',
  'audit_log',
  'approval_decisions',
  'operator_decisions',
  'workflow_promotions',
  'model_calls',
];
const hanse = TenantIdSchema.parse('hanse');

describe('the registry schema', () => {
  let db: PgliteDb;

  beforeAll(async () => {
    db = await PgliteDb.create(assets.migrations);
    await db.session().query(
      `INSERT INTO tenants (tenant_id, name, status, pack_name, pack_version, ontology_name, monthly_budget_micro_usd,
         max_concurrent_runs, runs_per_minute) VALUES ('hanse', 'Hanse', 'active', 'freight', 1, 'hf-ontology', 0, 1, 1)`,
    );
  }, 60_000);
  afterAll(() => db.close());

  it('applies migrations once: a second run applies nothing', async () => {
    expect(await migrate(db.session(), loadMigrations(assets.migrations))).toEqual([]);
  });

  it('refuses a migration that changed after it was applied', async () => {
    const changed = loadMigrations(assets.migrations).map((migration) => ({
      ...migration,
      checksum: 'changed',
    }));
    await expect(migrate(db.session(), changed)).rejects.toThrow(/changed after it was applied/);
  });

  it('puts an append-only trigger on every append-only table', async () => {
    const rows = await db.session().query(
      `SELECT c.relname AS table FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE t.tgname LIKE '%_append_only' AND NOT t.tgisinternal`,
    );
    expect(rows.map((row) => String(row.table)).sort()).toEqual([...APPEND_ONLY].sort());
  });

  it('rejects UPDATE and DELETE of an audit entry, for the tenant and for the owner', async () => {
    await db.tenant(hanse, (sql) =>
      sql.exec(
        `INSERT INTO audit_log (tenant_id, entry_id, actor, action, subject) VALUES ('hanse', 'e-1', 'anna', 'test', 'x')`,
      ),
    );
    // The application role has no UPDATE or DELETE grant on the table at all...
    await expect(
      db.tenant(hanse, (sql) => sql.exec(`UPDATE audit_log SET action = 'changed' WHERE entry_id = 'e-1'`)),
    ).rejects.toThrow(/permission denied/);
    await expect(
      db.tenant(hanse, (sql) => sql.exec(`DELETE FROM audit_log WHERE entry_id = 'e-1'`)),
    ).rejects.toThrow(/permission denied/);
    // ...and the trigger stops even the owner, who has every grant and bypasses row-level security.
    await expect(
      db.session().query(`UPDATE audit_log SET action = 'changed' WHERE entry_id = 'e-1'`),
    ).rejects.toThrow(/append-only/);
    await expect(db.session().query(`DELETE FROM audit_log WHERE entry_id = 'e-1'`)).rejects.toThrow(
      /append-only/,
    );
    const left = await db.tenant(hanse, (sql) => sql.exec(`SELECT 1 FROM audit_log WHERE entry_id = 'e-1'`));
    expect(left).toBe(1);
  });

  it('keeps money in integer columns: no float or numeric column holds an amount', async () => {
    const rows = await db.session().query(
      `SELECT table_name, column_name, data_type FROM information_schema.columns
        WHERE table_schema = 'public' AND (column_name LIKE '%minor%' OR column_name LIKE '%amount%' OR column_name LIKE '%usd%')`,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows)
      expect(['bigint', 'integer'], `${String(row.table_name)}.${String(row.column_name)}`).toContain(
        row.data_type,
      );
  });
});
