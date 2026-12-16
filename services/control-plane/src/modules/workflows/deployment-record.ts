import {
  type DeploymentRecord,
  DeploymentRecordSchema,
  type Environment,
  EnvironmentSchema,
  type TenantId,
  versionedRef,
} from '@bosun/contracts';
import { z } from 'zod';
import { intColumn, type Sql } from '../../db/db.ts';
import type { Deps } from '../../deps.ts';
import { notFound } from '../common.ts';

/**
 * The deployment record of a tenant environment (`DeploymentRecordSchema`, in the pool account's bucket next to
 * the bundles): the connection behind each gateway target, and the author of every workflow version deployed in
 * the environment. The executor cannot read the registry, so it signs the run context's connection and names
 * the author of an approval request from this record, and runs nothing without it.
 *
 * The record is derived from the registry alone, so writing it again changes nothing but `updatedAt`. Every
 * version that has a state machine version in the environment is listed, not only the live one: a run started
 * on an earlier version keeps running on it after a promotion or a rollback.
 *
 * Callers write it inside the registry transaction that makes their change visible, after `lockEnvironment`:
 * - the record is in the bucket before the transaction commits, and a run can start on a version only once the
 *   environment's live pointer has committed, so no run sees a bundle the record does not list;
 * - writers of one tenant environment are serialised by the lock, so the last record written was computed after
 *   every earlier change committed, and two promotions at once cannot drop each other's bundle;
 * - if the write fails the transaction rolls back and the change is refused, rather than taking effect with a
 *   record that does not describe it.
 */

/** Takes the tenant environment's row lock. Every record writer takes it first, so the lock order is the same. */
export async function lockEnvironment(sql: Sql, environment: Environment): Promise<void> {
  const row = await sql.maybe(
    z.object({ environment: z.string() }),
    'SELECT environment FROM tenant_environments WHERE environment = $1 FOR UPDATE',
    [environment],
  );
  if (row === undefined) throw notFound(`Environment ${environment}`);
}

/** The record as the registry has it in this transaction. */
export async function deploymentRecordOf(
  sql: Sql,
  tenantId: TenantId,
  environment: Environment,
  now: Date,
): Promise<DeploymentRecord> {
  const env = EnvironmentSchema.parse(environment);
  const connections = await sql.many(
    z.object({ target: z.string(), connection_id: z.string() }),
    `SELECT target, connection_id FROM connections
      WHERE environment = $1 AND type = 'tool_target' AND status = 'connected' AND target IS NOT NULL
      ORDER BY target`,
    [env],
  );
  const versions = await sql.many(
    z.object({ name: z.string(), version: intColumn, bundle_hash: z.string(), created_by: z.string() }),
    `SELECT name, version, bundle_hash, created_by FROM workflow_versions
      WHERE state_machine_version_arn_${env} IS NOT NULL AND bundle_hash IS NOT NULL
      ORDER BY name, version`,
  );
  // Parsed, so a value the executor would refuse (an id of the wrong form) stops the writer instead.
  return DeploymentRecordSchema.parse({
    tenantId,
    environment: env,
    connections: Object.fromEntries(connections.map((row) => [row.target, row.connection_id])),
    bundles: Object.fromEntries(
      versions.map((row) => [
        row.bundle_hash,
        { workflow: versionedRef(row.name, row.version), authoredBy: row.created_by },
      ]),
    ),
    updatedAt: now.toISOString(),
  });
}

/** Writes the record of the environment as this transaction sees it. Call after `lockEnvironment`. */
export async function writeDeploymentRecord(
  sql: Sql,
  deps: Pick<Deps, 'clock' | 'ports'>,
  tenantId: TenantId,
  environment: Environment,
  signal?: AbortSignal,
): Promise<string> {
  const record = await deploymentRecordOf(sql, tenantId, environment, deps.clock.now());
  return deps.ports.objects.putDeploymentRecord({ record, ...(signal === undefined ? {} : { signal }) });
}
