import { TenantIdSchema } from '@bosun/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SEED_PEOPLE, seedRegistry, subjectVariable } from '../src/seed/seed.ts';
import { assets, seedEnvironment } from './support/harness.ts';
import { PgliteDb } from './support/pglite-db.ts';

let db: PgliteDb;

beforeAll(async () => {
  db = await PgliteDb.create(assets.migrations);
}, 60_000);

afterAll(async () => {
  await db.close();
});

const MemberRow = z.object({
  display_name: z.string(),
  email: z.string(),
  roles: z.array(z.string()),
  attributes: z.record(z.string(), z.unknown()),
});

describe('the registry seed', () => {
  it('seeds the tenants, memberships, pack and sources, and a second run changes nothing', async () => {
    const env = seedEnvironment();
    const first = await seedRegistry(db, assets, env, new Date('2026-12-13T08:00:00.000Z'));
    expect(first.tenants).toEqual(['hanse', 'northwind', 'studio']);
    expect(first.skipped).toEqual([]);
    expect(first.people).toHaveLength(SEED_PEOPLE.length);
    expect(first.changes).toEqual(
      expect.arrayContaining(['hanse: memberships +4', 'northwind: memberships +1', 'hanse: tenants +1']),
    );
    expect(first.changes.some((line) => line.startsWith('hanse: ontology_elements +'))).toBe(true);

    const second = await seedRegistry(db, assets, env, new Date('2026-12-13T09:00:00.000Z'));
    expect(second.changes).toEqual([]);
    expect(second.people).toEqual(first.people);

    const carla = await db.tenant(TenantIdSchema.parse('hanse'), (sql) =>
      sql.one(
        MemberRow,
        'SELECT display_name, email, roles, attributes FROM memberships WHERE user_id = $1',
        ['sub-carla'],
      ),
    );
    expect(carla).toEqual({
      display_name: 'Carla Jensen',
      email: 'carla@hanse-freight.example',
      roles: ['operator', 'ops-approver'],
      attributes: { approvalLimitMinor: 100_000 },
    });
  }, 60_000);

  it('updates a changed e-mail, and skips a person whose subject is not given', async () => {
    const env = seedEnvironment();
    const carla = SEED_PEOPLE.find((person) => person.key === 'HANSE_CARLA');
    const junior = SEED_PEOPLE.find((person) => person.key === 'HANSE_JUNIOR');
    if (carla === undefined || junior === undefined) throw new Error('seed people changed');
    env.BOSUN_SEED_USER_HANSE_CARLA_EMAIL = 'carla.jensen@hanse-freight.example';
    delete env[subjectVariable(junior)];
    const report = await seedRegistry(db, assets, env, new Date('2026-12-13T10:00:00.000Z'));
    expect(report.changes).toEqual(['hanse: membership of Carla Jensen updated']);
    expect(report.skipped).toEqual(['BOSUN_SEED_USER_HANSE_JUNIOR_SUB']);
  }, 60_000);

  it('creates no runs, approvals or decisions', async () => {
    for (const table of ['runs', 'run_events', 'approvals', 'policy_decisions', 'steps']) {
      const count = await db.pg.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`);
      expect(count.rows[0]?.count, table).toBe(0);
    }
  });
});
