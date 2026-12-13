import {
  type RunEvent,
  RunEventSchema,
  type RunId,
  RunIdSchema,
  type RunSummary,
  RunSummarySchema,
  type StepRecord,
  StepRecordSchema,
  versionedRef,
} from '@bosun/contracts';
import { z } from 'zod';
import { intColumn, isoColumn, isoColumnOrNull, type Sql, stripNulls } from '../../db/db.ts';

export const RunRow = z.object({
  tenant_id: z.string(),
  run_id: z.string(),
  environment: z.enum(['test', 'prod']),
  workflow: z.string(),
  version: intColumn,
  status: z.enum(['queued', 'running', 'parked', 'completed', 'failed', 'cancelled']),
  initiator: z.string(),
  trigger_ref: z.string(),
  state_machine_version_arn: z.string(),
  trace_id: z.string(),
  started_at: isoColumn,
  ended_at: isoColumnOrNull,
  cost_micro_usd: intColumn,
  last_seq: intColumn,
  audit_hash: z.string().nullable(),
});
export type RunRow = z.infer<typeof RunRow>;

export const RUN_COLUMNS =
  'tenant_id, run_id, environment, workflow, version, status, initiator, trigger_ref, state_machine_version_arn, ' +
  'trace_id, started_at, ended_at, cost_micro_usd, last_seq, audit_hash';

export const FINAL_STATUSES: readonly RunRow['status'][] = ['completed', 'failed', 'cancelled'];

export function toRunSummary(row: RunRow): RunSummary {
  return RunSummarySchema.parse(
    stripNulls({
      runId: row.run_id,
      tenantId: row.tenant_id,
      environment: row.environment,
      workflow: versionedRef(row.workflow, row.version),
      status: row.status,
      initiator: row.initiator,
      triggerRef: row.trigger_ref,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      costMicroUsd: row.cost_micro_usd,
      lastSeq: row.last_seq,
    }),
  );
}

export async function findRun(sql: Sql, runId: string, forUpdate = false): Promise<RunRow | undefined> {
  if (!RunIdSchema.safeParse(runId).success) return undefined;
  return sql.maybe(
    RunRow,
    `SELECT ${RUN_COLUMNS} FROM runs WHERE run_id = $1${forUpdate ? ' FOR UPDATE' : ''}`,
    [runId],
  );
}

export async function runEvents(sql: Sql, runId: RunId, after = -1, limit = 10_000): Promise<RunEvent[]> {
  const rows = await sql.many(
    z.object({ event: RunEventSchema }),
    'SELECT event FROM run_events WHERE run_id = $1 AND seq > $2 ORDER BY seq LIMIT $3',
    [runId, after, limit],
  );
  return rows.map((row) => row.event);
}

export async function runSteps(sql: Sql, runId: RunId): Promise<StepRecord[]> {
  const rows = await sql.many(
    z.object({ record: StepRecordSchema }),
    'SELECT record FROM steps WHERE run_id = $1 ORDER BY ordinal',
    [runId],
  );
  return rows.map((row) => row.record);
}
