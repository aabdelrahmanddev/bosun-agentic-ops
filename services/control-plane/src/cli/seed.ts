import { openRegistry } from '../db/connect.ts';
import { emailVariable, SEED_PEOPLE, seedRegistry, subjectVariable } from '../seed/seed.ts';
import { registryEnv } from './registry-env.ts';

/**
 * `node dist/seed.mjs`: the registry seed for the demo cell, run by `demo` as a one-off ECS task
 * (`demo/src/lib/registry-seed.ts`). It applies pending migrations first, so it does not depend on the service
 * having started, then seeds and prints what it changed. Running it again changes nothing.
 *
 * Environment: the registry (`AWS_REGION`, `DB_SECRET_ARN`, `DB_NAME`) and, per person,
 * `BOSUN_SEED_USER_<KEY>_SUB` and `BOSUN_SEED_USER_<KEY>_EMAIL` for KEY in HANSE_OWNER, HANSE_CARLA,
 * HANSE_EXPERT, HANSE_JUNIOR, NORTHWIND_OWNER.
 */
const env = registryEnv(process.env);
const db = await openRegistry({ ...env, maxConnections: 1 });
try {
  const applied = await db.migrate();
  if (applied.length > 0) console.log(`Applied migrations: ${applied.join(', ')}.`);
  const report = await seedRegistry(db, env.assets, process.env, new Date());
  console.log(`Tenants: ${report.tenants.join(', ')}.`);
  console.log(`Members: ${report.people.join(', ') || 'none'}.`);
  for (const variable of report.skipped) console.log(`Skipped: ${variable} is not set.`);
  console.log(
    report.changes.length === 0
      ? 'Nothing changed: the registry was already seeded.'
      : `Changed:\n  ${report.changes.join('\n  ')}`,
  );
  const expected = SEED_PEOPLE.flatMap((person) => [subjectVariable(person), emailVariable(person)]);
  console.log(`Variables read: ${expected.join(', ')}.`);
} finally {
  await db.close();
}
