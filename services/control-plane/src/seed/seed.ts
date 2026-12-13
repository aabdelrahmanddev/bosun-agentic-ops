import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DEMO_TENANTS, ENVIRONMENTS, type TenantId, TenantIdSchema, versionedRef } from '@bosun/contracts';
import { sha256Hex } from '@bosun/core';
import { z } from 'zod';
import type { AssetPaths } from '../assets.ts';
import type { Db, Sql } from '../db/db.ts';
import { newId } from '../lib/ids.ts';
import { CONNECTORS } from '../modules/connections/catalogue.ts';
import { elementsFromTurtle, elementsToTurtle, type LoadedElement } from '../modules/ontology/elements.ts';
import { Pack } from '../modules/policies/pack.ts';
import { ensurePolicy } from '../modules/policies/repository.ts';

/**
 * The registry's starting state for the demo cell: the three tenants, the demo's people with their roles, the
 * freight pack's policies, the core ontology with Hanse's extensions, and each tenant's context sources. Safe to
 * run again: every write is an insert that leaves an existing row alone or an upsert of a membership, and the
 * report says what changed. It never creates runs, traces, decisions or approvals.
 *
 * People are identified by their Cognito subject ids, which the demo passes in environment variables
 * (`BOSUN_SEED_USER_<KEY>_SUB` and `BOSUN_SEED_USER_<KEY>_EMAIL`, as `demo/src/lib/users.ts` names them); a person
 * whose subject is missing is skipped and reported.
 *
 * Every tenant's rows are written inside that tenant's transaction (`db.tenant`), so row-level security checks
 * the seed's writes like any other; the system role stays read-only.
 */

export interface SeedPerson {
  readonly tenant: TenantId;
  /** The demo's key, upper case: `HANSE_CARLA` reads `BOSUN_SEED_USER_HANSE_CARLA_SUB`. */
  readonly key: string;
  readonly displayName: string;
  /** Used when `BOSUN_SEED_USER_<KEY>_EMAIL` is not set. */
  readonly email: string;
  readonly roles: readonly string[];
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
  readonly persona?: string;
}

const hanse = TenantIdSchema.parse('hanse');
const northwind = TenantIdSchema.parse('northwind');

/** The demo's people (`demo/src/lib/users.ts`, design §13.2). Fictional, on the reserved `.example` domain. */
export const SEED_PEOPLE: readonly SeedPerson[] = [
  {
    tenant: hanse,
    key: 'HANSE_OWNER',
    displayName: 'Anna Petersen',
    email: 'anna@hanse-freight.example',
    // Authors the workflow, selects the policy variant and writes custom policies: owner covers the last two.
    roles: ['owner', 'admin', 'author'],
    attributes: {},
    persona: 'ops-lead',
  },
  {
    tenant: hanse,
    key: 'HANSE_CARLA',
    displayName: 'Carla Jensen',
    email: 'carla@hanse-freight.example',
    roles: ['operator', 'ops-approver'],
    // EUR 1,000 in minor units: the approval matrix's limit of the operations lead.
    attributes: { approvalLimitMinor: 100_000 },
    persona: 'ops-lead',
  },
  {
    tenant: hanse,
    key: 'HANSE_EXPERT',
    displayName: 'Erik Lund',
    email: 'erik@hanse-freight.example',
    roles: ['expert'],
    attributes: {},
    persona: 'ops-lead',
  },
  {
    tenant: hanse,
    key: 'HANSE_JUNIOR',
    displayName: 'Dev Okafor',
    email: 'dev@hanse-freight.example',
    roles: ['operator'],
    attributes: {},
    persona: 'junior-operator',
  },
  {
    tenant: northwind,
    key: 'NORTHWIND_OWNER',
    displayName: 'Nora Lindqvist',
    email: 'nora@northwind.example',
    roles: ['owner', 'admin', 'author'],
    attributes: {},
    persona: 'ops-lead',
  },
];

export function subjectVariable(person: Pick<SeedPerson, 'key'>): string {
  return `BOSUN_SEED_USER_${person.key}_SUB`;
}

export function emailVariable(person: Pick<SeedPerson, 'key'>): string {
  return `BOSUN_SEED_USER_${person.key}_EMAIL`;
}

const TENANT_SETTINGS: Readonly<
  Record<string, { ontologyName: string; budgetMicroUsd: number; concurrent: number; perMinute: number }>
> = {
  hanse: { ontologyName: 'hf-ontology', budgetMicroUsd: 50_000_000, concurrent: 5, perMinute: 10 },
  northwind: { ontologyName: 'nw-ontology', budgetMicroUsd: 20_000_000, concurrent: 3, perMinute: 5 },
  studio: { ontologyName: 'studio-ontology', budgetMicroUsd: 10_000_000, concurrent: 2, perMinute: 5 },
};

const SourcesSchema = z.object({
  tenant: z.string(),
  ontology: z.object({
    name: z.string(),
    version: z.int().min(1),
    core: z.string(),
    extensions: z.string().nullable(),
  }),
  documentSource: z.object({
    files: z.array(
      z.object({
        path: z.string(),
        documentId: z.string(),
        title: z.string(),
        sensitivity: z.string(),
        placement: z.string(),
      }),
    ),
  }),
  structuredSource: z.object({ tables: z.array(z.object({ name: z.string() })) }).optional(),
  personas: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(['user', 'workflow-service']),
      description: z.string(),
      read: z.object({
        documentSensitivities: z.array(z.string()),
        columnSensitivities: z.array(z.string()),
        tables: z.array(z.string()),
      }),
    }),
  ),
});
type Sources = z.infer<typeof SourcesSchema>;

export interface SeedReport {
  readonly tenants: readonly string[];
  /** `tenant/Display Name` of every person whose membership was written or checked. */
  readonly people: readonly string[];
  /** The subject variables that were not set: those people have no membership. */
  readonly skipped: readonly string[];
  /** What this run changed, one line per tenant and table; empty when the registry was already seeded. */
  readonly changes: readonly string[];
}

/** The tenant-owned tables the seed writes, counted before and after to report what changed. */
const SEEDED_TABLES = [
  'tenants',
  'tenant_environments',
  'memberships',
  'policies',
  'connections',
  'context_documents',
  'personas',
  'ontology_elements',
  'ontology_versions',
] as const;

const CountRow = z.object({ count: z.coerce.number() });

async function counts(sql: Sql): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  for (const table of SEEDED_TABLES) {
    result.set(table, (await sql.one(CountRow, `SELECT count(*) AS count FROM ${table}`)).count);
  }
  return result;
}

export async function seedRegistry(
  db: Db,
  assets: AssetPaths,
  env: Readonly<Record<string, string | undefined>>,
  now: Date,
): Promise<SeedReport> {
  const pack = new Pack(assets.pack);
  const coreFile = join(assets.context, 'packs', 'freight', 'ontology', 'core.ttl');
  const core = elementsFromTurtle(readFileSync(coreFile, 'utf8'), basename(coreFile), 'core');
  const people: string[] = [];
  const skipped: string[] = [];
  const changes: string[] = [];
  for (const tenant of DEMO_TENANTS) {
    const settings = TENANT_SETTINGS[tenant.id];
    if (settings === undefined) continue;
    const sources = readSources(assets, tenant.id);
    await db.tenant(tenant.id, async (sql) => {
      const before = await counts(sql);
      await sql.exec(
        `INSERT INTO tenants (tenant_id, name, status, pack_name, pack_version, ontology_name, monthly_budget_micro_usd,
                              max_concurrent_runs, runs_per_minute)
         VALUES ($1, $2, 'active', $3, $4, $5, $6, $7, $8) ON CONFLICT (tenant_id) DO NOTHING`,
        [
          tenant.id,
          tenant.name,
          pack.ref.name,
          pack.ref.version,
          sources?.ontology.name ?? settings.ontologyName,
          settings.budgetMicroUsd,
          settings.concurrent,
          settings.perMinute,
        ],
      );
      for (const environment of ENVIRONMENTS) {
        await sql.exec(
          `INSERT INTO tenant_environments (tenant_id, environment, enforcement_mode) VALUES ($1, $2, 'ENFORCE')
           ON CONFLICT (tenant_id, environment) DO NOTHING`,
          [tenant.id, environment],
        );
      }
      for (const person of SEED_PEOPLE.filter((candidate) => candidate.tenant === tenant.id)) {
        const subject = env[subjectVariable(person)]?.trim();
        if (subject === undefined || subject === '') {
          skipped.push(subjectVariable(person));
          continue;
        }
        const email = env[emailVariable(person)]?.trim() || person.email;
        await sql.exec('INSERT INTO users (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [subject]);
        // Updates only when something differs, so that a second run reports no change.
        const written = await sql.many(
          z.object({ created: z.boolean() }),
          `INSERT INTO memberships (tenant_id, user_id, email, display_name, roles, attributes, persona)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (tenant_id, user_id) DO UPDATE
             SET email = EXCLUDED.email, display_name = EXCLUDED.display_name, roles = EXCLUDED.roles,
                 attributes = EXCLUDED.attributes, persona = EXCLUDED.persona
             WHERE (memberships.email, memberships.display_name, memberships.roles, memberships.attributes, memberships.persona)
                   IS DISTINCT FROM (EXCLUDED.email, EXCLUDED.display_name, EXCLUDED.roles, EXCLUDED.attributes, EXCLUDED.persona)
           RETURNING (xmax = 0) AS created`,
          [
            tenant.id,
            subject,
            email,
            person.displayName,
            [...person.roles],
            JSON.stringify(person.attributes),
            person.persona ?? null,
          ],
        );
        if (written[0]?.created === false)
          changes.push(`${tenant.id}: membership of ${person.displayName} updated`);
        people.push(`${tenant.id}/${person.displayName}`);
      }
      await seedPolicies(sql, pack, tenant.id, now);
      await seedConnections(sql, tenant.id, now);
      if (sources !== undefined) await seedSources(sql, assets, tenant.id, sources, core, now);
      const after = await counts(sql);
      for (const table of SEEDED_TABLES) {
        const added = (after.get(table) ?? 0) - (before.get(table) ?? 0);
        if (added > 0) changes.push(`${tenant.id}: ${table} +${added}`);
      }
    });
  }
  return { tenants: DEMO_TENANTS.map((tenant) => tenant.id), people, skipped, changes };
}

function readSources(assets: AssetPaths, tenantId: string): Sources | undefined {
  try {
    return SourcesSchema.parse(
      JSON.parse(readFileSync(join(assets.context, 'tenants', tenantId, 'sources.json'), 'utf8')),
    );
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The pack's baseline and permits as the tenant's policy records. The environments' stacks deploy them. */
async function seedPolicies(sql: Sql, pack: Pack, tenantId: TenantId, now: Date): Promise<void> {
  for (const policy of pack.policies) {
    if (policy.kind !== 'baseline' && policy.kind !== 'permit') continue;
    await ensurePolicy(
      sql,
      {
        tenantId,
        sourceId: policy.id,
        title: policy.title,
        kind: 'baseline',
        assurance: policy.label,
        language: policy.language,
        text: policy.template,
        tools: policy.tools,
        reading: policy.title,
        provenance: { source: policy.kind === 'baseline' ? 'platform' : 'pack', pack: pack.ref },
        status: 'active',
      },
      now,
    );
  }
}

/**
 * The tool targets each environment's stack registers on its gateway (the system of record and mail). Slack
 * and the document source are connected in the demo, through the API.
 */
async function seedConnections(sql: Sql, tenantId: TenantId, now: Date): Promise<void> {
  for (const environment of ENVIRONMENTS) {
    for (const connector of CONNECTORS.filter(
      (candidate) => candidate.connector === 'tms' || candidate.connector === 'mail',
    )) {
      await sql.exec(
        `INSERT INTO connections (tenant_id, connection_id, environment, connector, type, display_name, target, auth,
                                  has_credential, status, tools, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, 'connected', $9, 'platform')
         ON CONFLICT (tenant_id, environment, connector) DO NOTHING`,
        [
          tenantId,
          newId('con', now),
          environment,
          connector.connector,
          connector.type,
          connector.displayName,
          connector.target ?? null,
          connector.auth,
          connector.tools,
        ],
      );
    }
  }
}

async function seedSources(
  sql: Sql,
  assets: AssetPaths,
  tenantId: TenantId,
  sources: Sources,
  core: readonly LoadedElement[],
  now: Date,
): Promise<void> {
  for (const file of sources.documentSource.files) {
    await sql.exec(
      `INSERT INTO context_documents (tenant_id, document_id, path, title, sensitivity, placement) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, document_id) DO NOTHING`,
      [tenantId, file.documentId, file.path, file.title, file.sensitivity, file.placement],
    );
  }
  for (const persona of sources.personas) {
    await sql.exec(
      `INSERT INTO personas (tenant_id, persona, kind, description, tables, document_sensitivities, column_sensitivities)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (tenant_id, persona) DO NOTHING`,
      [
        tenantId,
        persona.id,
        persona.kind,
        persona.description,
        persona.read.tables,
        persona.read.documentSensitivities,
        persona.read.columnSensitivities,
      ],
    );
  }
  const extensions =
    sources.ontology.extensions === null
      ? []
      : elementsFromTurtle(
          readFileSync(join(assets.root, sources.ontology.extensions), 'utf8'),
          basename(sources.ontology.extensions),
          'extension',
        );
  const all = [...core, ...extensions];
  for (const { element, toolFields } of all) {
    await sql.exec(
      `INSERT INTO ontology_elements (tenant_id, iri, layer, kind, element, review_state, tool_fields)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (tenant_id, iri) DO NOTHING`,
      [
        tenantId,
        element.iri,
        element.layer,
        element.kind,
        JSON.stringify(element),
        element.review.state,
        [...toolFields],
      ],
    );
  }
  const ref = versionedRef(sources.ontology.name, sources.ontology.version);
  const turtle = elementsToTurtle(
    tenantId,
    ref,
    all.map((loaded) => loaded.element),
  );
  await sql.exec(
    `INSERT INTO ontology_versions (tenant_id, version, ref, core_version, turtle_hash, turtle, elements, element_count, approved_by, approved_at)
     SELECT $1, $2, $3, t.pack_version, $4, $5, $6, $7, 'platform', $8 FROM tenants t WHERE t.tenant_id = $1
     ON CONFLICT (tenant_id, version) DO NOTHING`,
    [
      tenantId,
      sources.ontology.version,
      ref,
      sha256Hex(turtle),
      turtle,
      JSON.stringify(all.map((loaded) => ({ element: loaded.element, toolFields: loaded.toolFields }))),
      all.length,
      now.toISOString(),
    ],
  );
}
