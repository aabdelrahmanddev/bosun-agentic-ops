import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TenantIdSchema } from '@bosun/contracts';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { type App, buildApp } from '../../src/app.ts';
import { assetPaths } from '../../src/assets.ts';
import type { Deps } from '../../src/deps.ts';
import { joseVerifier } from '../../src/http/auth.ts';
import { emailVariable, SEED_PEOPLE, seedRegistry, subjectVariable } from '../../src/seed/seed.ts';
import { type FakePorts, fakePorts, POOL } from './fakes.ts';
import { PgliteDb } from './pglite-db.ts';
import { CLIENT_ID, ISSUER, type TokenKit, tokenKit } from './tokens.ts';

export const assets = assetPaths();

/** A clock tests move by hand. */
export class TestClock {
  #now: Date;

  constructor(start: string) {
    this.#now = new Date(start);
  }

  now(): Date {
    return new Date(this.#now);
  }

  advance(ms: number): void {
    this.#now = new Date(this.#now.getTime() + ms);
  }
}

/** The demo's people by first name (`carla` is Carla Jensen of Hanse, `nora` is Nora of Northwind). */
const DEMO_PEOPLE: Readonly<Record<string, string>> = {
  anna: 'HANSE_OWNER',
  carla: 'HANSE_CARLA',
  erik: 'HANSE_EXPERT',
  dev: 'HANSE_JUNIOR',
  nora: 'NORTHWIND_OWNER',
};

/**
 * Two more Hanse members that only the tests have: an author who is not the owner (so that promotion to prod by
 * someone other than the author can be shown) and a security officer who approves up to EUR 10,000 for finance.
 */
const TEST_PEOPLE = [
  { name: 'ben', displayName: 'Ben Hartmann', roles: ['author'], attributes: {}, persona: null },
  {
    name: 'sam',
    displayName: 'Sam Keller',
    roles: ['security', 'finance-approver'],
    attributes: { approvalLimitMinor: 1_000_000 },
    persona: 'ops-lead',
  },
] as const;

export const SUBJECTS: Readonly<Record<string, string>> = Object.fromEntries([
  ...Object.keys(DEMO_PEOPLE).map((name) => [name, `sub-${name}`]),
  ...TEST_PEOPLE.map((person) => [person.name, `sub-${person.name}`]),
]);

/** The seed's environment as the demo sets it, for the demo's people. */
export function seedEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, key] of Object.entries(DEMO_PEOPLE)) {
    const person = SEED_PEOPLE.find((candidate) => candidate.key === key);
    if (person === undefined) throw new Error(`No seed person ${key}.`);
    env[subjectVariable(person)] = `sub-${name}`;
    env[emailVariable(person)] = `${name}@hanse-freight.example`;
  }
  return env;
}

export interface Harness extends App {
  readonly db: PgliteDb;
  readonly ports: FakePorts;
  readonly clock: TestClock;
  readonly tokens: TokenKit;
  readonly deps: Deps;
  /** An authenticated request as a seeded person. */
  as(person: string, options: InjectOptions): Promise<LightMyRequestResponse>;
  close(): Promise<void>;
}

export async function createHarness(): Promise<Harness> {
  const db = await PgliteDb.create(assets.migrations);
  const clock = new TestClock(new Date(Date.now()).toISOString());
  const tokens = await tokenKit();
  await seedRegistry(db, assets, seedEnvironment(), clock.now());
  await db.tenant(TenantIdSchema.parse('hanse'), async (sql) => {
    for (const person of TEST_PEOPLE) {
      await sql.exec('INSERT INTO users (user_id) VALUES ($1)', [`sub-${person.name}`]);
      await sql.exec(
        `INSERT INTO memberships (tenant_id, user_id, email, display_name, roles, attributes, persona)
         VALUES ('hanse', $1, $2, $3, $4, $5, $6)`,
        [
          `sub-${person.name}`,
          `${person.name}@hanse-freight.example`,
          person.displayName,
          [...person.roles],
          JSON.stringify(person.attributes),
          person.persona,
        ],
      );
    }
  });
  const ports = fakePorts();
  const deps: Deps = {
    db,
    ports,
    verifier: joseVerifier({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      keys: tokens.keys,
      clockToleranceSeconds: 5,
    }),
    clock,
    random: { bytes: (length) => new Uint8Array(randomBytes(length)) },
    settings: {
      stage: 'dev',
      region: 'eu-central-1',
      poolAccountId: POOL,
      issuer: 'bosun-dev',
      models: {
        extract: { modelId: 'test.extract-model', fallbackModelId: 'test.extract-fallback' },
        agent: { modelId: 'test.agent-model', fallbackModelId: 'test.agent-fallback' },
      },
      assets,
    },
  };
  const built = await buildApp(deps, { streamTiming: { pollMs: 10, heartbeatMs: 30, maxMs: 2_000 } });
  await built.app.ready();
  // Migrated above (PGlite); the tests drive the workers themselves.
  built.readiness.markReady();
  return {
    ...built,
    db,
    ports,
    clock,
    tokens,
    deps,
    async as(person, options) {
      const subject = SUBJECTS[person];
      if (subject === undefined) throw new Error(`No seeded person "${person}".`);
      const token = await tokens.token(subject);
      return built.app.inject({
        ...options,
        headers: { ...options.headers, authorization: `Bearer ${token}` },
      });
    },
    async close() {
      await built.app.close();
      await db.close();
    },
  };
}

/** The manifest-discrepancy workflow as it ships in `workflows/`, with its trigger schema. */
export function manifestWorkflowDraft(ontology = 'hf-ontology@11'): {
  spec: Record<string, unknown>;
  sops: Record<string, string>;
  schemas: Record<string, unknown>;
} {
  const dir = join(assets.root, 'workflows', 'manifest-discrepancy');
  const spec: Record<string, unknown> = JSON.parse(readFileSync(join(dir, 'workflow.v1.json'), 'utf8'));
  return {
    spec: { ...spec, ontology },
    sops: {},
    schemas: { 'trigger.schema.json': JSON.parse(readFileSync(join(dir, 'trigger.schema.json'), 'utf8')) },
  };
}
