import { z } from 'zod';
import { OntologyRuleSchema } from './context.ts';
import {
  ApprovalIdSchema,
  McpToolNameSchema,
  PersonaSchema,
  RunIdSchema,
  StepIdSchema,
  UserIdSchema,
  VersionedRefSchema,
} from './ids.ts';
import { UsdCentsSchema } from './money.ts';
import { IsoDateTimeSchema, Sha256HexSchema } from './primitives.ts';
import { IdempotencyModeSchema, RiskClassSchema } from './tools.ts';
import {
  ApprovalRoutingSchema,
  ExpressionSchema,
  OnDenySchema,
  PortNameSchema,
  PortRefSchema,
  StepInputSchema,
  TriggerSchema,
} from './workflow-spec.ts';

/**
 * The contract between the compiled state machine and the step executor (§6.3): the error names the executor
 * throws and the state machine matches, the input of every task the state machine starts, what each task
 * answers, and the execution plan the executor reads from the release bundle.
 *
 * The compiler in `libs/core` writes all of these into the Amazon States Language definition and the bundle;
 * the executor parses them. Nothing here is interpreted by a model.
 */

// --- Error names ------------------------------------------------------------------------------------

/**
 * The `name` of the error the executor throws from a task. Step Functions matches it in `Retry` and `Catch`.
 * Only `retryable`, `throttled` and `reconcilePending` are ever retried by the state machine.
 */
export const STEP_ERRORS = {
  /** A transient failure with no effect: a read or model time-out, a definite rejection of a write. */
  retryable: 'Bosun.Retryable',
  /** A model or a target is throttling. Retried more often and for longer than `retryable`. */
  throttled: 'Bosun.Throttled',
  /**
   * The outcome of a write is open and an earlier attempt may still be in flight. Retried only after the
   * ledger's in-flight window has passed, when the next attempt reconciles through the ledger: it resends to a
   * target that deduplicates, looks the change up, or parks it for a person. It never resends blind.
   */
  reconcilePending: 'Bosun.ReconcilePending',
  /** Policy or the interceptor refused the call and the step has no branch for a denial. */
  policyDenied: 'Bosun.PolicyDenied',
  /** An approver rejected the request. */
  approvalRejected: 'Bosun.ApprovalRejected',
  /** Nobody decided the request before it expired, after any escalation. */
  approvalExpired: 'Bosun.ApprovalExpired',
  /** A write may have landed and the platform cannot tell. Never retried: the run parks for reconciliation. */
  outcomeUnknown: 'Bosun.OutcomeUnknown',
  /** The run or the tenant has spent its budget. */
  budgetExceeded: 'Bosun.BudgetExceeded',
  /** The run passed its deadline. */
  deadlineExceeded: 'Bosun.DeadlineExceeded',
  /** Anything else: a bug, an invalid bundle, an input that fails validation. */
  fatal: 'Bosun.Fatal',
} as const;
export type StepErrorName = (typeof STEP_ERRORS)[keyof typeof STEP_ERRORS];
export const StepErrorNameSchema = z.enum([
  STEP_ERRORS.retryable,
  STEP_ERRORS.throttled,
  STEP_ERRORS.reconcilePending,
  STEP_ERRORS.policyDenied,
  STEP_ERRORS.approvalRejected,
  STEP_ERRORS.approvalExpired,
  STEP_ERRORS.outcomeUnknown,
  STEP_ERRORS.budgetExceeded,
  STEP_ERRORS.deadlineExceeded,
  STEP_ERRORS.fatal,
]);

// --- Ports and placeholders -------------------------------------------------------------------------

/** The port of a step that declares none and was not denied. */
export const DEFAULT_PORT = 'done';

/**
 * Tokens the compiler leaves in the state machine definition. The deployer replaces them when it creates
 * the state-machine version, so the definition and its hash do not depend on an account, and the bundle
 * hash (which covers the definition's hash) can be written into the definition.
 */
export const ASL_PLACEHOLDERS = {
  /** ARN of the step executor's Lambda alias. */
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal token of a definition substitution
  executorFunctionArn: '${ExecutorFunctionArn}',
  /** Hash of the release bundle the definition belongs to. */
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal token of a definition substitution
  bundleHash: '${BundleHash}',
} as const;

/** A `foreach` runs as an inline `Map`; the executor refuses a list longer than this (§6.3). */
export const MAX_INLINE_MAP_ITEMS = 40;

/**
 * The time-out of the step executor function, in seconds. The pool stack sets it on the function and the
 * compiler sizes the state time-outs and the longest step around it (D-038, D-040), so both read it here.
 * Lambda stops an invocation at this point, so nothing an invocation started can put an event after it.
 */
export const EXECUTOR_FUNCTION_TIMEOUT_SECONDS = 330;

// --- Execution input --------------------------------------------------------------------------------

/**
 * The input admission passes to `StartExecution`. The state machine reads it from its context object and
 * hands it to every task; it never carries the tenant, which the executor takes from the state machine's tag.
 */
export const RunExecutionInputSchema = z.strictObject({
  /** A user id, or the id of the authenticated trigger endpoint. Becomes the `ini` claim. */
  initiator: z.string().min(1).max(128),
  /** Object key of the trigger payload in the tenant's bucket. */
  triggerRef: z.string().min(1),
  /** The trace of the run. */
  traceId: z.string().min(1),
});
export type RunExecutionInput = z.infer<typeof RunExecutionInputSchema>;

// --- Task input -------------------------------------------------------------------------------------

/** Which element of a `foreach` a task is for. */
export const TaskItemSchema = z.strictObject({
  /** Position in the list the `foreach` expression yielded. */
  index: z.int().nonnegative(),
  /** The item's key, as the `foreach` task answered it. Part of the step-scoped idempotency key. */
  key: z.string().min(1).max(64),
});
export type TaskItem = z.infer<typeof TaskItemSchema>;

/** What a failed state left behind, as Step Functions writes it in a `Catch`. */
export const TaskErrorSchema = z.object({ Error: z.string(), Cause: z.string().optional() });
export type TaskError = z.infer<typeof TaskErrorSchema>;

const taskBase = {
  /** The execution name, which is the run id. */
  runId: RunIdSchema,
  bundleHash: Sha256HexSchema,
  /** `$$.State.RetryCount`: 0 on the first attempt. */
  attempt: z.int().nonnegative(),
  run: RunExecutionInputSchema.extend({
    /** `$$.Execution.StartTime`. The run's deadline counts from here. */
    startedAt: IsoDateTimeSchema,
  }),
  /**
   * `$$.StateMachine.Id`: the ARN of the state machine that invoked the task, written by Step Functions from
   * the context object, so the execution input cannot set it. The executor takes the tenant from this
   * state machine's tags, never from anything else in the input. Optional only so inputs of state machines
   * compiled before it existed still parse; the executor refuses a task without it.
   */
  stateMachineArn: z.string().min(1).max(256).optional(),
};

const stepTaskBase = {
  ...taskBase,
  stepId: StepIdSchema,
  /**
   * Where this task's record lives in the run state kept in the tenant's step store: `steps/<stepId>`, or
   * `steps/<stepId>/items/<index>` inside a `foreach`. Outputs are written there first-writer-wins.
   */
  statePath: z.string().min(1),
  item: TaskItemSchema.optional(),
};

/** Runs one step, or one element of a `foreach` step. */
export const RunStepTaskSchema = z.strictObject({
  ...stepTaskBase,
  task: z.literal('step'),
  kind: z.enum(['agent', 'tool', 'rule', 'approval']),
  /** `approved` only for the repeat of a denied call after an approving decision. */
  lane: z.enum(['step', 'approved']),
  /** The approval whose token the `approved` lane call carries. */
  approvalId: ApprovalIdSchema.optional(),
});

/** Resolves a `foreach` expression, stores the items and answers their keys. */
export const ForeachTaskSchema = z.strictObject({ ...stepTaskBase, task: z.literal('foreach') });

/** Opens an approval request and returns; the state machine waits on the task token. */
export const ApprovalTaskSchema = z.strictObject({
  ...stepTaskBase,
  task: z.literal('approval'),
  /** `gate` for an `approval` step, `policy_denial` for a tool step's `onDeny`. */
  origin: z.enum(['gate', 'policy_denial']),
  /** `escalated` once the first role let the request expire. */
  stage: z.enum(['first', 'escalated']),
  taskToken: z.string().min(1),
});

/** Parks the run in the operator's queue; the state machine waits on the task token. */
export const OperatorTaskSchema = z.strictObject({
  ...stepTaskBase,
  task: z.literal('operator'),
  /** `denied`: the step's `onDeny` is `escalate`. `outcome_unknown`: a write must be reconciled by a person. */
  reason: z.enum(['denied', 'outcome_unknown']),
  taskToken: z.string().min(1),
});

/** Undoes the committed writes of one step, newest first, from the ledger. */
export const CompensateTaskSchema = z.strictObject({
  ...stepTaskBase,
  task: z.literal('compensate'),
  /** The failure that started the compensation chain. */
  error: TaskErrorSchema,
});

/** Closes the run: final cost, audit hash, the `run.completed` or `run.failed` event. */
export const FinishTaskSchema = z.strictObject({
  ...taskBase,
  task: z.literal('finish'),
  outcome: z.enum(['completed', 'failed']),
  error: TaskErrorSchema.optional(),
});

// --- Task output ------------------------------------------------------------------------------------

/** What a `step` task answers. The state machine keeps only `port`; payloads stay in the step store. */
export const StepTaskOutputSchema = z.object({
  /** A port the step declares, `denied` for a refused tool call, otherwise `done`. Always present. */
  port: PortNameSchema,
  /** Object key of the step output. */
  outputRef: z.string().min(1).optional(),
});
export type StepTaskOutput = z.infer<typeof StepTaskOutputSchema>;

export const ForeachTaskOutputSchema = z.object({
  /** One key per element, in order. Unique within the step. */
  itemKeys: z.array(TaskItemSchema.shape.key).max(MAX_INLINE_MAP_ITEMS),
});
export type ForeachTaskOutput = z.infer<typeof ForeachTaskOutputSchema>;

/**
 * What the approval service sends with `SendTaskSuccess`. A rejection is an outcome, not an error, so both
 * verdicts use success. The token itself is not here: the executor reads it by approval id.
 */
export const ApprovalTaskOutputSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  approvalId: ApprovalIdSchema,
  /** The person who decided, for the run's `approval.decided` event (D-038). */
  decidedBy: UserIdSchema,
});
export type ApprovalTaskOutput = z.infer<typeof ApprovalTaskOutputSchema>;

/**
 * What the operator's decision sends with `SendTaskSuccess`.
 * - `retry`: run the step again (the policy changed, or the write was established as not applied).
 * - `continue`: the write was established as applied; go on with the next step.
 * - `abandon`: fail the run and compensate.
 */
export const OperatorTaskOutputSchema = z.object({ decision: z.enum(['retry', 'continue', 'abandon']) });
export type OperatorTaskOutput = z.infer<typeof OperatorTaskOutputSchema>;

// --- The end of a wait ------------------------------------------------------------------------------

/**
 * Records how a wait ended (D-038). The state machine runs it between a wait and the Choice that routes on the
 * wait's answer, and between an approval request's last expiry and the failure that follows. It carries what
 * the wait answered, so it is defined after the outputs above. It only emits run events: the state machine
 * discards its output and, once its retries are spent, goes on as if it had succeeded, so the run's path never
 * depends on the timeline.
 */
export const WaitEndTaskSchema = z.strictObject({
  ...stepTaskBase,
  task: z.literal('wait_end'),
  ended: z.discriminatedUnion('by', [
    /** A person decided the approval request: what the approval wait answered. */
    z.strictObject({ by: z.literal('approval'), result: ApprovalTaskOutputSchema }),
    /** The operator answered the park: what the operator wait answered. */
    z.strictObject({ by: z.literal('operator'), result: OperatorTaskOutputSchema }),
    /**
     * Nobody decided the approval request before its last stage ran out. The request's id is not in the state
     * machine's data then, so the executor derives it again from what the request was opened for.
     */
    z.strictObject({ by: z.literal('expiry'), origin: ApprovalTaskSchema.shape.origin }),
  ]),
});

// --- Every task -------------------------------------------------------------------------------------

export const StepTaskInputSchema = z.discriminatedUnion('task', [
  RunStepTaskSchema,
  ForeachTaskSchema,
  ApprovalTaskSchema,
  OperatorTaskSchema,
  WaitEndTaskSchema,
  CompensateTaskSchema,
  FinishTaskSchema,
]);
export type StepTaskInput = z.infer<typeof StepTaskInputSchema>;
export type StepTaskKind = StepTaskInput['task'];
/** The input of one kind of task: `StepTaskOf<'approval'>`. */
export type StepTaskOf<Task extends StepTaskKind> = Extract<StepTaskInput, { task: Task }>;

// --- Execution plan ---------------------------------------------------------------------------------

/** Retries of one step, with the compiler's defaults filled in. */
export const RetryPlanSchema = z.object({
  /** Total attempts, the first included. */
  maxAttempts: z.int().min(1).max(8),
  intervalSeconds: z.int().min(1),
  rate: z.number().min(1),
  maxDelaySeconds: z.int().min(1),
});
export type RetryPlan = z.infer<typeof RetryPlanSchema>;

const compiledStepBase = {
  id: StepIdSchema,
  when: PortRefSchema.optional(),
  foreach: ExpressionSchema.optional(),
  /** The input template, resolved by the executor against the run state just before the step runs. */
  input: StepInputSchema,
  timeoutSeconds: z.int().positive(),
  retry: RetryPlanSchema,
};

export const CompiledAgentStepSchema = z.object({
  ...compiledStepBase,
  kind: z.literal('agent'),
  /** `name@version` of an entry in the bundle's `agents`. */
  agent: VersionedRefSchema,
  /** `model_call`: one structured call made by the executor. `session`: a session on the agent host. */
  mode: z.enum(['model_call', 'session']),
});

export const CompiledToolStepSchema = z.object({
  ...compiledStepBase,
  kind: z.literal('tool'),
  tool: McpToolNameSchema,
  risk: RiskClassSchema,
  idempotency: z.object({
    mode: IdempotencyModeSchema,
    /** The argument the platform-derived key is written into. */
    keyArgument: z.string().min(1).optional(),
    /** Business fields the key is derived from. Without them the key is scoped to run, step and item. */
    keyFields: z.array(z.string().min(1)).optional(),
  }),
  /** For mode `lookup`: the read that tells whether a write with a given key landed. */
  reconcile: z.object({ tool: McpToolNameSchema, keyArgument: z.string().min(1) }).optional(),
  monetary: z.object({ amountField: z.string().min(1), currencyField: z.string().min(1) }).optional(),
  /** The call that undoes this step's write. Absent for a read and for a write declared irreversible. */
  compensate: z
    .object({
      tool: McpToolNameSchema,
      input: StepInputSchema,
      /** The argument of the compensating tool that takes `comp:<key>`. */
      keyArgument: z.string().min(1),
    })
    .optional(),
  onDeny: OnDenySchema,
});

export const CompiledRuleStepSchema = z.object({
  ...compiledStepBase,
  kind: z.literal('rule'),
  /** The approved rules of the pinned ontology version, with their parameters, in evaluation order. */
  rules: z.array(OntologyRuleSchema).min(1),
  ports: z.array(PortNameSchema).min(1),
});

export const CompiledApprovalStepSchema = z.object({
  ...compiledStepBase,
  kind: z.literal('approval'),
  approval: ApprovalRoutingSchema,
});

export const CompiledStepSchema = z.discriminatedUnion('kind', [
  CompiledAgentStepSchema,
  CompiledToolStepSchema,
  CompiledRuleStepSchema,
  CompiledApprovalStepSchema,
]);
export type CompiledStep = z.infer<typeof CompiledStepSchema>;
export type CompiledAgentStep = z.infer<typeof CompiledAgentStepSchema>;
export type CompiledToolStep = z.infer<typeof CompiledToolStepSchema>;
export type CompiledRuleStep = z.infer<typeof CompiledRuleStepSchema>;
export type CompiledApprovalStep = z.infer<typeof CompiledApprovalStepSchema>;

/**
 * What the executor needs to run a step when all it is given is a step id: every step with its defaults
 * resolved, and the run-level settings the signed run context carries.
 */
export const ExecutionPlanSchema = z.object({
  persona: PersonaSchema,
  /** The run's cost ceiling. */
  maxCostUsdCents: UsdCentsSchema,
  /** The run fails this long after `$$.Execution.StartTime`. Also the state machine's `TimeoutSeconds`. */
  deadlineSeconds: z.int().positive(),
  trigger: TriggerSchema,
  /** In execution order. */
  steps: z.array(CompiledStepSchema).min(1),
});
export type ExecutionPlan = z.infer<typeof ExecutionPlanSchema>;
