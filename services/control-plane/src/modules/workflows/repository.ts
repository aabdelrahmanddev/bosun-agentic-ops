import {
  type Environment,
  JsonSchemaSchema,
  versionedRef,
  type Workflow,
  type WorkflowDraft,
  WorkflowDraftSchema,
  WorkflowSchema,
  type WorkflowVersion,
  WorkflowVersionSchema,
} from '@bosun/contracts';
import { z } from 'zod';
import { intColumn, intColumnOrNull, isoColumn, isoColumnOrNull, type Sql, stripNulls } from '../../db/db.ts';

const WorkflowRow = z.object({
  tenant_id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  latest_version: intColumn,
  live_test: intColumnOrNull,
  live_prod: intColumnOrNull,
  updated_at: isoColumn,
});

export const VersionRow = z.object({
  tenant_id: z.string(),
  name: z.string(),
  version: intColumn,
  stage: z.enum(['draft', 'test', 'prod']),
  spec: z.unknown(),
  sops: z.record(z.string(), z.string()),
  schemas: z.record(z.string(), JsonSchemaSchema),
  spec_hash: z.string(),
  bundle_hash: z.string().nullable(),
  ontology_ref: z.string(),
  state_machine_version_arn_test: z.string().nullable(),
  state_machine_version_arn_prod: z.string().nullable(),
  created_by: z.string(),
  created_at: isoColumn,
  promoted_by: z.string().nullable(),
  promoted_at: isoColumnOrNull,
});
export type VersionRow = z.infer<typeof VersionRow>;

const WORKFLOW_COLUMNS = 'tenant_id, name, description, latest_version, live_test, live_prod, updated_at';
const VERSION_COLUMNS =
  'tenant_id, name, version, stage, spec, sops, schemas, spec_hash, bundle_hash, ontology_ref, ' +
  'state_machine_version_arn_test, state_machine_version_arn_prod, created_by, created_at, promoted_by, promoted_at';

export function toWorkflow(row: z.infer<typeof WorkflowRow>): Workflow {
  return WorkflowSchema.parse(
    stripNulls({
      tenantId: row.tenant_id,
      name: row.name,
      description: row.description,
      latestVersion: row.latest_version,
      live: stripNulls({ test: row.live_test, prod: row.live_prod }),
      updatedAt: row.updated_at,
    }),
  );
}

export function toVersion(row: VersionRow): WorkflowVersion {
  const arn = row.stage === 'prod' ? row.state_machine_version_arn_prod : row.state_machine_version_arn_test;
  return WorkflowVersionSchema.parse(
    stripNulls({
      tenantId: row.tenant_id,
      ref: versionedRef(row.name, row.version),
      name: row.name,
      version: row.version,
      stage: row.stage,
      specHash: row.spec_hash,
      bundleHash: row.bundle_hash,
      ontologyVersion: row.ontology_ref,
      stateMachineVersionArn: arn,
      createdBy: row.created_by,
      createdAt: row.created_at,
      promotedBy: row.promoted_by,
      promotedAt: row.promoted_at,
    }),
  );
}

export function toDraft(row: VersionRow): WorkflowDraft {
  return WorkflowDraftSchema.parse({ spec: row.spec, sops: row.sops, schemas: row.schemas });
}

export function stateMachineArnOf(row: VersionRow, environment: Environment): string | null {
  return environment === 'test' ? row.state_machine_version_arn_test : row.state_machine_version_arn_prod;
}

export async function findWorkflow(sql: Sql, name: string, forUpdate = false): Promise<Workflow | undefined> {
  const row = await sql.maybe(
    WorkflowRow,
    `SELECT ${WORKFLOW_COLUMNS} FROM workflows WHERE name = $1${forUpdate ? ' FOR UPDATE' : ''}`,
    [name],
  );
  return row === undefined ? undefined : toWorkflow(row);
}

export async function listWorkflows(sql: Sql): Promise<Workflow[]> {
  const rows = await sql.many(WorkflowRow, `SELECT ${WORKFLOW_COLUMNS} FROM workflows ORDER BY name`);
  return rows.map(toWorkflow);
}

export async function findVersion(
  sql: Sql,
  name: string,
  version: number,
  forUpdate = false,
): Promise<VersionRow | undefined> {
  return sql.maybe(
    VersionRow,
    `SELECT ${VERSION_COLUMNS} FROM workflow_versions WHERE name = $1 AND version = $2${forUpdate ? ' FOR UPDATE' : ''}`,
    [name, version],
  );
}

export async function listVersions(sql: Sql, name: string): Promise<VersionRow[]> {
  return sql.many(
    VersionRow,
    `SELECT ${VERSION_COLUMNS} FROM workflow_versions WHERE name = $1 ORDER BY version DESC`,
    [name],
  );
}

/** The version new runs of an environment start on, or the latest when `environment` is not given. */
export async function liveVersion(
  sql: Sql,
  name: string,
  environment: Environment | undefined,
): Promise<VersionRow | undefined> {
  const workflow = await findWorkflow(sql, name);
  if (workflow === undefined) return undefined;
  const version = environment === undefined ? workflow.latestVersion : workflow.live[environment];
  return version === undefined ? undefined : findVersion(sql, name, version);
}
