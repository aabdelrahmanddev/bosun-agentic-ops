import { z } from 'zod';
import { ErrorCodeSchema } from './errors.ts';
import {
  type Environment,
  EnvironmentSchema,
  type IdempotencyKey,
  IdempotencyKeySchema,
  LaneSchema,
  type McpToolName,
  McpToolNameSchema,
  type RunId,
  RunIdSchema,
  StepIdSchema,
  type TenantId,
  TenantIdSchema,
} from './ids.ts';
import { EpochSecondsSchema, IsoDateTimeSchema, Sha256HexSchema } from './primitives.ts';

/**
 * The idempotency ledger (§6.3, TD-07): one entry per side effect, in the pool account's DynamoDB table.
 * Every transition is a conditional write, so the interceptors can be invoked more than once safely.
 *
 * The protocol, for a write with key K:
 * 1. Reserve: K absent → write `RESERVED` with the action hash.
 * 2. K is `COMMITTED` with the same action hash → answer with the recorded result; the target is not called.
 * 3. K exists with a different action hash → `idempotency_conflict`.
 * 4. K is `RESERVED` (an earlier attempt may have landed): mode `native` → send again with the same key;
 *    mode `lookup` → `reconcile_required`, the executor runs the reconcile read and resolves the entry;
 *    mode `none` → `UNKNOWN`, a person reconciles. A write is never retried blind.
 * 5. Commit: success → `COMMITTED` with the result reference; definite rejection → `FAILED_DEFINITE`
 *    (a retry may reserve again); time-out or 5xx → the entry stays `RESERVED`. A refusal before dispatch
 *    (a policy denial, an invalidated policy session) of an attempt that resent an open outcome (`resendOf`)
 *    proves nothing about the earlier attempt: the entry stays open.
 */
export const LEDGER_STATES = ['RESERVED', 'COMMITTED', 'FAILED_DEFINITE', 'UNKNOWN'] as const;
export const LedgerStateSchema = z.enum(LEDGER_STATES);
export type LedgerState = z.infer<typeof LedgerStateSchema>;

export const LedgerEntrySchema = z.object({
  // Key: (tenant, environment, idempotency key).
  tenantId: TenantIdSchema,
  environment: EnvironmentSchema,
  idempotencyKey: IdempotencyKeySchema,

  /** Hash of the canonical action. A second call with the same key must carry the same hash. */
  actionHash: Sha256HexSchema,
  state: LedgerStateSchema,
  /** How many times the call was let through to the target. */
  attempts: z.int().min(1),
  /**
   * Present when the latest attempt resent a write whose outcome was open (mode `native`): the state the entry
   * was in when that attempt claimed it. An earlier attempt may have landed, so a refusal of this attempt
   * before it reached the target leaves the outcome open instead of closing it. Absent on a first attempt and
   * on an attempt after a definite failure, where nothing earlier can have landed.
   */
  resendOf: z.enum(['RESERVED', 'UNKNOWN']).optional(),
  runId: RunIdSchema,
  stepId: StepIdSchema,
  tool: McpToolNameSchema,
  /** The lane of the attempt that reserved the entry. */
  lane: LaneSchema,
  /** Object key of the recorded result in the tenant's bucket prefix. Present once `COMMITTED`. */
  resultRef: z.string().min(1).optional(),
  /** Why the target rejected the call. Present once `FAILED_DEFINITE`. */
  failure: z.object({ code: ErrorCodeSchema, message: z.string() }).optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
  /** DynamoDB time-to-live. Step-scoped keys: 90 days after the run ends. Business keys: 400 days. */
  expiresAt: EpochSecondsSchema,
});
export type LedgerEntry = z.infer<typeof LedgerEntrySchema>;

/** Retention of ledger entries, in days (§8). */
export const LEDGER_RETENTION_DAYS = { stepKey: 90, businessKey: 400 } as const;

/**
 * The durable counter of one tool within one run (TD-07). The request interceptor adds to it with a
 * conditional update that fails if a limit from the run context would be passed. It survives a change of
 * policy-session generation, and a wait of days for an approver.
 */
export const DurableCounterSchema = z.object({
  tenantId: TenantIdSchema,
  environment: EnvironmentSchema,
  runId: RunIdSchema,
  tool: McpToolNameSchema,
  /** Calls let through so far. */
  count: z.int().nonnegative(),
  /** Sum of the tool's monetary field over those calls, in minor units. 0 for a tool without one. */
  sumMinor: z.int().nonnegative(),
  updatedAt: IsoDateTimeSchema,
  expiresAt: EpochSecondsSchema,
});
export type DurableCounter = z.infer<typeof DurableCounterSchema>;

/**
 * Keys of the ledger table. The partition key starts with the tenant id, and IAM requires it to match the
 * tenant tag of the caller's session (`dynamodb:LeadingKeys`), so one tenant's session cannot read or write
 * another tenant's entries. Keep these in step with the IAM condition in `infra/`.
 */
export const LEDGER_KEY_ATTRIBUTES = { partitionKey: 'pk', sortKey: 'sk' } as const;

export function ledgerPartitionKey(tenantId: TenantId, environment: Environment): string {
  return `${tenantId}#${environment}`;
}

export function ledgerEntrySortKey(idempotencyKey: IdempotencyKey): string {
  return `IDEM#${idempotencyKey}`;
}

export function durableCounterSortKey(runId: RunId, tool: McpToolName): string {
  return `CTR#${runId}#${tool}`;
}

/** Sort key of the record that marks an approval token's nonce as used. */
export function approvalNonceSortKey(nonce: string): string {
  return `NONCE#${nonce}`;
}
