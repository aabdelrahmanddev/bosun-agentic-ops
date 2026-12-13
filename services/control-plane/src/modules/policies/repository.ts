import {
  type AssuranceLabel,
  type EnforcementMode,
  type Environment,
  type McpToolName,
  type PolicyKind,
  type PolicyLanguage,
  type PolicyProvenance,
  type PolicyRecord,
  PolicyRecordSchema,
  type PolicyStatus,
  type TenantId,
} from '@bosun/contracts';
import { sha256Hex } from '@bosun/core';
import { z } from 'zod';
import { isoColumn, type Sql, stripNulls, textArray } from '../../db/db.ts';
import { newId } from '../../lib/ids.ts';

const PolicyRow = z.object({
  policy_id: z.string(),
  tenant_id: z.string(),
  source_id: z.string(),
  title: z.string(),
  kind: z.string(),
  assurance: z.string(),
  language: z.string(),
  text: z.string(),
  text_hash: z.string(),
  tools: textArray,
  reading: z.string().nullable(),
  provenance: z.unknown(),
  status: z.string(),
  created_at: isoColumn,
  updated_at: isoColumn,
});

const ActivationRow = z.object({
  policy_id: z.string(),
  environment: z.string(),
  mode: z.string(),
  engine_policy_id: z.string(),
  activated_by: z.string(),
  activated_at: isoColumn,
});

export interface PolicyFilter {
  readonly kind?: PolicyKind;
  readonly policyId?: string;
  readonly sourceId?: string;
}

/** Policy records with their activations, in creation order. */
export async function loadPolicies(sql: Sql, filter: PolicyFilter = {}): Promise<PolicyRecord[]> {
  const rows = await sql.many(
    PolicyRow,
    `SELECT policy_id, tenant_id, source_id, title, kind, assurance, language, text, text_hash, tools, reading,
            provenance, status, created_at, updated_at
       FROM policies
      WHERE ($1::text IS NULL OR kind = $1) AND ($2::text IS NULL OR policy_id = $2) AND ($3::text IS NULL OR source_id = $3)
      ORDER BY created_at, policy_id`,
    [filter.kind ?? null, filter.policyId ?? null, filter.sourceId ?? null],
  );
  if (rows.length === 0) return [];
  const activations = await sql.many(
    ActivationRow,
    `SELECT policy_id, environment, mode, engine_policy_id, activated_by, activated_at FROM policy_activations
      WHERE policy_id = ANY($1::text[]) ORDER BY environment DESC`,
    [rows.map((row) => row.policy_id)],
  );
  return rows.map((row) =>
    PolicyRecordSchema.parse(
      stripNulls({
        policyId: row.policy_id,
        tenantId: row.tenant_id,
        title: row.title,
        kind: row.kind,
        assurance: row.assurance,
        language: row.language,
        text: row.text,
        textHash: row.text_hash,
        tools: row.tools,
        reading: row.reading,
        provenance: row.provenance,
        status: row.status,
        activations: activations
          .filter((activation) => activation.policy_id === row.policy_id)
          .map((activation) => ({
            environment: activation.environment,
            mode: activation.mode,
            enginePolicyId: activation.engine_policy_id,
            activatedAt: activation.activated_at,
            activatedBy: activation.activated_by,
          })),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }),
    ),
  );
}

export async function policyBySource(sql: Sql, sourceId: string): Promise<PolicyRecord | undefined> {
  const [record] = await loadPolicies(sql, { sourceId });
  return record;
}

export interface NewPolicy {
  readonly tenantId: TenantId;
  /** The pack policy id or the pipeline id: also the policy's name in the engine. */
  readonly sourceId: string;
  readonly title: string;
  readonly kind: PolicyKind;
  readonly assurance: AssuranceLabel;
  readonly language: PolicyLanguage;
  /** The template, `{{gatewayArn}}` unfilled. */
  readonly text: string;
  readonly tools: readonly McpToolName[];
  readonly reading?: string;
  readonly provenance: PolicyProvenance;
  readonly status: PolicyStatus;
}

/** Creates the record of a policy once; a repeat returns the record that exists, with the status updated. */
export async function ensurePolicy(sql: Sql, policy: NewPolicy, now: Date): Promise<PolicyRecord> {
  const existing = await policyBySource(sql, policy.sourceId);
  if (existing !== undefined) {
    if (existing.status !== policy.status) {
      await sql.exec('UPDATE policies SET status = $2, updated_at = now() WHERE policy_id = $1', [
        existing.policyId,
        policy.status,
      ]);
    }
    const [updated] = await loadPolicies(sql, { policyId: existing.policyId });
    return updated ?? existing;
  }
  const policyId = newId('pol', now);
  await sql.exec(
    `INSERT INTO policies (tenant_id, policy_id, source_id, title, kind, assurance, language, text, text_hash, tools,
                           reading, provenance, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      policy.tenantId,
      policyId,
      policy.sourceId,
      policy.title.slice(0, 200),
      policy.kind,
      policy.assurance,
      policy.language,
      policy.text,
      sha256Hex(policy.text),
      [...policy.tools],
      policy.reading ?? null,
      JSON.stringify(policy.provenance),
      policy.status,
    ],
  );
  const [created] = await loadPolicies(sql, { policyId });
  if (created === undefined) throw new Error('A policy record just written could not be read back.');
  return created;
}

export async function upsertActivation(
  sql: Sql,
  activation: {
    tenantId: TenantId;
    policyId: string;
    environment: Environment;
    mode: EnforcementMode;
    enginePolicyId: string;
    actor: string;
  },
): Promise<void> {
  await sql.exec(
    `INSERT INTO policy_activations (tenant_id, policy_id, environment, mode, engine_policy_id, activated_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (policy_id, environment) DO UPDATE
       SET mode = EXCLUDED.mode, engine_policy_id = EXCLUDED.engine_policy_id,
           activated_by = EXCLUDED.activated_by, activated_at = now()`,
    [
      activation.tenantId,
      activation.policyId,
      activation.environment,
      activation.mode,
      activation.enginePolicyId,
      activation.actor,
    ],
  );
}

/** Maps engine policy names (pack ids, pipeline ids) to registry policy ids, for decision records. */
export async function policyIdsBySource(
  sql: Sql,
  sourceIds: readonly string[],
): Promise<Map<string, string>> {
  if (sourceIds.length === 0) return new Map();
  const rows = await sql.many(
    z.object({ source_id: z.string(), policy_id: z.string() }),
    'SELECT source_id, policy_id FROM policies WHERE source_id = ANY($1::text[])',
    [[...new Set(sourceIds)]],
  );
  return new Map(rows.map((row) => [row.source_id, row.policy_id]));
}
