import { z } from 'zod';
import { ApprovalVerdictSchema } from './approval.ts';
import { ContextRefSchema } from './context.ts';
import { ErrorCodeSchema } from './errors.ts';
import {
  ApprovalIdSchema,
  EnvironmentSchema,
  IdempotencyKeySchema,
  LaneSchema,
  McpToolNameSchema,
  ModelRoleSchema,
  PersonaSchema,
  RoleNameSchema,
  RunIdSchema,
  StepIdSchema,
  TenantIdSchema,
  UserIdSchema,
  VersionedRefSchema,
} from './ids.ts';
import { LedgerStateSchema } from './ledger.ts';
import { MicroUsdSchema } from './money.ts';
import { IsoDateTimeSchema, Sha256HexSchema } from './primitives.ts';

/**
 * The run event stream. The executor and the interceptors in the pool account emit these to EventBridge;
 * the projector in the cell turns them into the run index, the live timeline and the trace.
 *
 * Events carry ids, hashes, sizes and timings only. A prompt, a tool input or a tool result never appears in
 * an event: payloads stay in the tenant's bucket and are referenced by object key or hash.
 */

const eventBase = {
  /**
   * The tenant, as the emitter knows it. The projector does not trust this field: it derives the tenant
   * from the source account and the deployer-set tag of the emitting resource, and drops an event whose
   * field disagrees.
   */
  tenantId: TenantIdSchema,
  environment: EnvironmentSchema,
  runId: RunIdSchema,
  /**
   * Position of the event within its run, from an atomic counter in the tenant's step store. It grows
   * strictly; gaps are allowed. Clients ask for "events after sequence n".
   */
  seq: z.int().nonnegative(),
  time: IsoDateTimeSchema,
  /** The trace of the run, to join the event with spans and logs. */
  traceId: z.string().min(1),
};

const stepEventBase = {
  ...eventBase,
  stepId: StepIdSchema,
  /** Which element of a `foreach` the event belongs to. */
  itemKey: z.string().min(1).optional(),
};

/** A failure, as shown on the timeline. The message never contains a payload. */
const EventErrorSchema = z.object({ code: ErrorCodeSchema, message: z.string() });

/** Why a run is waiting. */
export const ParkReasonSchema = z.enum(['approval', 'model_unavailable', 'context_unavailable', 'operator']);
export type ParkReason = z.infer<typeof ParkReasonSchema>;

/**
 * What happened to a tool call.
 * - `succeeded`: the target was called and answered with success.
 * - `failed`: the target rejected the call definitely.
 * - `replayed`: the ledger held a committed result for the key; the target was not called again.
 * - `unknown`: the target was called and the outcome is not established (time-out, 5xx).
 * - `not_called`: the call was denied before it reached the target.
 */
export const ToolOutcomeSchema = z.enum(['succeeded', 'failed', 'replayed', 'unknown', 'not_called']);
export type ToolOutcome = z.infer<typeof ToolOutcomeSchema>;

export const RunStartedSchema = z.object({
  ...eventBase,
  type: z.literal('run.started'),
  workflow: VersionedRefSchema,
  bundleHash: Sha256HexSchema,
  /** A user id, or the id of the authenticated trigger endpoint. */
  initiator: z.string().min(1),
  persona: PersonaSchema,
  /** Object key of the trigger payload in the tenant's bucket. */
  triggerRef: z.string().min(1),
});

/**
 * Which element of a `foreach` a wait belongs to, on `run.parked` and `run.resumed`. The elements of a `Map`
 * over reads or agents run at once, so two of them can wait at the same time; a wait is named by its step and
 * element, and `run.resumed` ends the wait of the same name. Absent for a step that is not a `foreach`.
 */
const WaitItemKeySchema = z.string().min(1).optional();

export const RunParkedSchema = z.object({
  ...eventBase,
  type: z.literal('run.parked'),
  reason: ParkReasonSchema,
  stepId: StepIdSchema.optional(),
  itemKey: WaitItemKeySchema,
});

export const RunResumedSchema = z.object({
  ...eventBase,
  type: z.literal('run.resumed'),
  stepId: StepIdSchema.optional(),
  itemKey: WaitItemKeySchema,
});

export const RunCompletedSchema = z.object({
  ...eventBase,
  type: z.literal('run.completed'),
  /** Total cost of the run. */
  costMicroUsd: MicroUsdSchema,
  /** Final hash of the run's audit chain, also stored in the registry. */
  auditHash: Sha256HexSchema.optional(),
});

export const RunFailedSchema = z.object({
  ...eventBase,
  type: z.literal('run.failed'),
  error: EventErrorSchema,
  stepId: StepIdSchema.optional(),
  costMicroUsd: MicroUsdSchema,
});

export const RunCancelledSchema = z.object({
  ...eventBase,
  type: z.literal('run.cancelled'),
  cancelledBy: UserIdSchema,
  reason: z.string().max(500),
});

export const StepStartedSchema = z.object({
  ...stepEventBase,
  type: z.literal('step.started'),
  kind: z.enum(['agent', 'tool', 'rule', 'approval']),
  /** 1 for the first attempt. */
  attempt: z.int().min(1),
});

export const StepCompletedSchema = z.object({
  ...stepEventBase,
  type: z.literal('step.completed'),
  attempt: z.int().min(1),
  /** The port the step left through, if it has ports. */
  port: z.string().min(1).optional(),
  /** Object key of the step output in the tenant's step store or bucket. */
  outputRef: z.string().min(1).optional(),
  outputHash: Sha256HexSchema.optional(),
});

export const StepFailedSchema = z.object({
  ...stepEventBase,
  type: z.literal('step.failed'),
  attempt: z.int().min(1),
  error: EventErrorSchema,
});

export const StepRetriedSchema = z.object({
  ...stepEventBase,
  type: z.literal('step.retried'),
  /** The attempt that is about to start. */
  attempt: z.int().min(2),
  /** Why the previous attempt ended. */
  cause: EventErrorSchema,
});

export const ModelCalledSchema = z.object({
  ...stepEventBase,
  type: z.literal('model.called'),
  /** The model id actually invoked. */
  modelId: z.string().min(1),
  modelRole: ModelRoleSchema,
  /** True when the fallback model of the role was used. */
  fallback: z.boolean(),
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
  latencyMs: z.int().nonnegative(),
  costMicroUsd: MicroUsdSchema,
});

export const ToolCalledSchema = z.object({
  ...stepEventBase,
  type: z.literal('tool.called'),
  tool: McpToolNameSchema,
  lane: LaneSchema,
  /** Whether policy and the interceptor let the call through. The policy id arrives later, as a decision record. */
  decision: z.enum(['allowed', 'denied']),
  /**
   * For a denial, the ids of the determining policies as the enforcement point knows them (the engine's
   * policy names, which are the pack ids, or `interceptor:<check>`). The projector maps them to registry ids.
   */
  determiningPolicies: z.array(z.string().min(1).max(128)).optional(),
  /** For a denial, what was refused in plain language: "session total 54000 exceeds 50000". No tool input. */
  reading: z.string().min(1).max(500).optional(),
  outcome: ToolOutcomeSchema,
  /** Present for writes. */
  idempotencyKey: IdempotencyKeySchema.optional(),
  /** State of the ledger entry after the call. Present for writes that reached the ledger. */
  ledgerState: LedgerStateSchema.optional(),
  latencyMs: z.int().nonnegative(),
});

export const ApprovalRequestedSchema = z.object({
  ...stepEventBase,
  type: z.literal('approval.requested'),
  approvalId: ApprovalIdSchema,
  actionHash: Sha256HexSchema,
  requiredRole: RoleNameSchema,
  expiresAt: IsoDateTimeSchema,
});

export const ApprovalDecidedSchema = z.object({
  ...stepEventBase,
  type: z.literal('approval.decided'),
  approvalId: ApprovalIdSchema,
  verdict: ApprovalVerdictSchema,
  decidedBy: UserIdSchema,
});

export const ApprovalExpiredSchema = z.object({
  ...stepEventBase,
  type: z.literal('approval.expired'),
  approvalId: ApprovalIdSchema,
  /** The role the request moved to. Absent when the request ended. */
  escalatedTo: RoleNameSchema.optional(),
});

export const CompensationStartedSchema = z.object({
  ...stepEventBase,
  type: z.literal('compensation.started'),
  /** The compensating tool. `stepId` is the step whose write is being undone. */
  tool: McpToolNameSchema,
  /** `comp:<key of the write being undone>`. */
  idempotencyKey: IdempotencyKeySchema,
});

export const CompensationCompletedSchema = z.object({
  ...stepEventBase,
  type: z.literal('compensation.completed'),
  tool: McpToolNameSchema,
  /** A failed compensation becomes a task for a person. */
  outcome: z.enum(['succeeded', 'failed']),
});

export const ContextQueriedSchema = z.object({
  ...stepEventBase,
  type: z.literal('context.queried'),
  ref: ContextRefSchema,
  latencyMs: z.int().nonnegative(),
});

export const RunEventSchema = z.discriminatedUnion('type', [
  RunStartedSchema,
  RunParkedSchema,
  RunResumedSchema,
  RunCompletedSchema,
  RunFailedSchema,
  RunCancelledSchema,
  StepStartedSchema,
  StepCompletedSchema,
  StepFailedSchema,
  StepRetriedSchema,
  ModelCalledSchema,
  ToolCalledSchema,
  ApprovalRequestedSchema,
  ApprovalDecidedSchema,
  ApprovalExpiredSchema,
  CompensationStartedSchema,
  CompensationCompletedSchema,
  ContextQueriedSchema,
]);
export type RunEvent = z.infer<typeof RunEventSchema>;
export type RunEventType = RunEvent['type'];
/** The event with the given `type`: `RunEventOf<'tool.called'>`. */
export type RunEventOf<Type extends RunEventType> = Extract<RunEvent, { type: Type }>;

// --- EventBridge ------------------------------------------------------------------------------------

/** `source` of every run event on EventBridge. The projector's rule matches on it. */
export const RUN_EVENT_SOURCE = 'bosun.run';

/** `detail-type` of every run event. The kind of event is `detail.type`. */
export const RUN_EVENT_DETAIL_TYPE = 'Bosun Run Event';

/** A run event as EventBridge delivers it. */
export const RunEventEnvelopeSchema = z.object({
  id: z.string().min(1),
  source: z.literal(RUN_EVENT_SOURCE),
  'detail-type': z.literal(RUN_EVENT_DETAIL_TYPE),
  /** The pool account that emitted the event. Set by EventBridge, so it can be trusted. */
  account: z.string().regex(/^\d{12}$/),
  region: z.string().min(1),
  time: IsoDateTimeSchema,
  /** ARN of the state machine the run executes on; its tenant tag is what the projector trusts. */
  resources: z.array(z.string()),
  detail: RunEventSchema,
});
export type RunEventEnvelope = z.infer<typeof RunEventEnvelopeSchema>;
