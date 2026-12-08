import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PgliteDb, migrate, type Db } from '../src/db';

describe('migrations', () => {
  it('apply once, record their names, and are skipped when already applied', async () => {
    const db = await PgliteDb.create();
    const dir = await mkdtemp(path.join(tmpdir(), 'mig-'));
    await writeFile(path.join(dir, '0001_a.sql'), 'create table a (id int);');
    await writeFile(path.join(dir, '0002_b.sql'), 'create table b (id int);');
    expect(await migrate(db, dir)).toEqual(['0001_a.sql', '0002_b.sql']);
    expect(await migrate(db, dir)).toEqual([]);
    await db.close();
  });

  it('skip a migration another process applied after this one read schema_migrations (concurrent start-up)', async () => {
    const real = await PgliteDb.create();
    const dir = await mkdtemp(path.join(tmpdir(), 'mig-'));
    await writeFile(path.join(dir, '0001_a.sql'), 'create table a (id int);');
    expect(await migrate(real, dir)).toEqual(['0001_a.sql']);
    // A process that started before the other one committed: its view of schema_migrations is stale (empty).
    const stale: Db = { ...real, kind: real.kind, tenant: real.tenant.bind(real), exec: real.exec.bind(real), close: real.close.bind(real), system: real.system.bind(real), admin: async () => [] as never };
    expect(await migrate(stale, dir)).toEqual([]);
    // the connection is usable afterwards (the failed transaction was rolled back)
    expect(await real.admin((q) => q.q('select count(*)::int as n from schema_migrations'))).toEqual([{ n: 1 }]);
    await real.close();
  });

  it('roll back a failing migration completely', async () => {
    const db = await PgliteDb.create();
    const dir = await mkdtemp(path.join(tmpdir(), 'mig-'));
    await writeFile(path.join(dir, '0001_bad.sql'), 'create table c (id int);\nselect * from does_not_exist;');
    await expect(migrate(db, dir)).rejects.toThrow(/does_not_exist/);
    expect(await db.admin((q) => q.q("select to_regclass('c') as t"))).toEqual([{ t: null }]);
    await db.close();
  });
});
