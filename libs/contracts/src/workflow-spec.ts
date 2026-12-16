import { z } from 'zod';
import { OntologyIriSchema } from './context.ts';
import {
  AgentNameSchema,
  McpToolNameSchema,
  ModelRoleSchema,
  PersonaSchema,
  RoleNameSchema,
  StepIdSchema,
  VersionedRefSchema,
  VersionNumberSchema,
  WorkflowNameSchema,
} from './ids.ts';
import { UsdCentsSchema } from './money.ts';
import { IsoDurationSchema, JsonObjectSchema, JsonSchemaSchema } from './primitives.ts';
import { IdempotencyModeSchema, RiskClassSchema } from './tools.ts';

/**
 * The Workflow Spec (§6.2): the declarative, versioned description of one repeated task. An author or the
 * drafter writes it; the compiler in `libs/core` turns it into a release bundle.
 *
 * This file checks shape only. Everything that needs a second document belongs to the compiler: that step
 * ids are unique, that references resolve, that expressions parse, the deterministic/agentic rule (an agent
 * holds no monetary tool) and the Rule of Two. A spec can therefore parse here and still fail to compile.
 *
 * Objects are strict: an unknown key is an error, so a typo in an option is reported, not ignored.
 */

export const WORKFLOW_API_VERSION = 'bosun/v1';

/** Above this the compiler refuses the spec: an execution must stay far below Step Functions' limits. */
export const MAX_INLINE_STEPS = 200;

// --- Expressions and references ---------------------------------------------------------------------

/**
 * A single `{{...}}` expression that yields a value, for example `{{steps.validate.overweightContainers}}`.
 * The expression language (paths into `trigger`, `steps.<id>`, `item`, `result`, and a fixed set of
 * functions) is defined and evaluated in `libs/core`; no user code is ever executed.
 */
export const ExpressionSchema = z
  .string()
  .regex(/^\{\{[^{}]+\}\}$/, 'expected a single expression of the form "{{...}}"');
export type Expression = z.infer<typeof ExpressionSchema>;

/** The name of an output port of a step: `clean`, `discrepancy`, `approved`, `rejected`, `denied`. */
export const PortNameSchema = z
  .string()
  .max(40)
  .regex(/^[a-z][A-Za-z0-9]*$/, 'expected a camelCase name');
export type PortName = z.infer<typeof PortNameSchema>;

/** `<stepId>.<port>`: the step runs only if that earlier step left through that port. */
export const PortRefSchema = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.[a-z][A-Za-z0-9]*$/, 'expected "<stepId>.<port>"');
export type PortRef = z.infer<typeof PortRefSchema>;

export function parsePortRef(ref: PortRef): { stepId: string; port: string } {
  const dot = ref.lastIndexOf('.');
  return { stepId: ref.slice(0, dot), port: ref.slice(dot + 1) };
}

/**
 * The input of a step: a JSON object whose string values may contain `{{...}}` expressions, resolved by the
 * executor just before the step runs.
 */
export const StepInputSchema = JsonObjectSchema;

// --- Step options -----------------------------------------------------------------------------------

/** How the idempotency key of a write is derived and how the target makes a retry safe. */
export const StepIdempotencySchema = z.strictObject({
  /** Must equal the tool descriptor's mode; stated in the spec so that a reviewer sees it. */
  mode: IdempotencyModeSchema,
  /**
   * Business fields of the step input that identify the effect (`[reference, containerNo, chargeType]`).
   * With a key, the idempotency key is a hash of these fields, which also stops a second run of the same
   * business event. Without one, the key is scoped to the run, the step and, in a `foreach`, the item.
   */
  key: z.array(z.string().min(1)).min(1).optional(),
});
export type StepIdempotency = z.infer<typeof StepIdempotencySchema>;

/** The call that undoes a step's write. `{{result...}}` refers to the result of the write being undone. */
export const CompensationSchema = z.strictObject({
  tool: McpToolNameSchema,
  input: StepInputSchema,
});
export type Compensation = z.infer<typeof CompensationSchema>;

/** Who is asked to approve, within which limit, and for how long. */
export const ApprovalRoutingSchema = z.strictObject({
  /** The role an approver must hold. */
  role: RoleNameSchema,
  /**
   * Name of the membership attribute that holds the approver's monetary limit in minor units
   * (`approvalLimitMinor`). The approval policy refuses an approver whose limit is below the amount.
   */
  limitAttr: z.string().min(1).max(64).optional(),
  /** The request expires after this long (`PT4H`). */
  expires: IsoDurationSchema,
  /** The role the request moves to when it expires undecided. Without one, expiry ends the request. */
  escalateTo: RoleNameSchema.optional(),
});
export type ApprovalRouting = z.infer<typeof ApprovalRoutingSchema>;

/**
 * What happens when policy denies a deterministic step's call.
 * - `approval`: a person is asked; on approval the call is made again in the `approved` lane.
 * - `escalate`: the run parks in the operator's queue with the denial.
 * - `fail`: the run fails and its committed writes are compensated.
 */
export const OnDenySchema = z.discriminatedUnion('action', [
  ApprovalRoutingSchema.extend({ action: z.literal('approval') }),
  z.strictObject({ action: z.literal('escalate') }),
  z.strictObject({ action: z.literal('fail') }),
]);
export type OnDeny = z.infer<typeof OnDenySchema>;

/** Retries of a read, a rule or a model call. A write is retried only through the ledger protocol. */
export const RetrySchema = z.strictObject({
  /** Total attempts, the first included. */
  maxAttempts: z.int().min(1).max(8),
  /** Exponential backoff with full jitter. Defaults come from the compiler (2 s, factor 2, at most 60 s). */
  backoff: z
    .strictObject({
      intervalSeconds: z.int().min(1).max(3600),
      rate: z.number().min(1).max(10),
      maxDelaySeconds: z.int().min(1).max(3600),
    })
    .optional(),
});
export type Retry = z.infer<typeof RetrySchema>;

// --- Steps ------------------------------------------------------------------------------------------

const stepBase = {
  id: StepIdSchema,
  /** For the author and the reviewer. Not shown to a model. */
  description: z.string().max(500).optional(),
  /** Run only if the named earlier step left through the named port. */
  when: PortRefSchema.optional(),
  /** Run once per element of the list the expression yields. Inside the step, `item` is the element. */
  foreach: ExpressionSchema.optional(),
  input: StepInputSchema.optional(),
  retry: RetrySchema.optional(),
  /** The step is failed after this long (`PT60S`). Defaults per kind come from the compiler. */
  timeout: IsoDurationSchema.optional(),
};

/**
 * A model-driven step. Its output is a typed proposal, never an action. If the agent definition lists
 * tools, the step runs as a session on the agent host; with none it is a single structured model call made
 * by the executor.
 */
export const AgentStepSchema = z.strictObject({
  ...stepBase,
  kind: z.literal('agent'),
  /** `name@version` of an entry in the spec's `agents`. */
  agent: VersionedRefSchema,
});

/** A deterministic call of one gateway tool by the executor. */
export const ToolStepSchema = z.strictObject({
  ...stepBase,
  kind: z.literal('tool'),
  tool: McpToolNameSchema,
  /** Must equal the tool descriptor's risk class; stated in the spec so that a reviewer sees it. */
  risk: RiskClassSchema.optional(),
  /** Required for every write. */
  idempotency: StepIdempotencySchema.optional(),
  /**
   * How the write is undone if a later step fails. `none` is the explicit statement that it cannot be
   * (an e-mail that was sent); such steps are ordered after the reversible ones.
   */
  compensate: z.union([z.literal('none'), CompensationSchema]).optional(),
  /** Without it, a denial fails the step. */
  onDeny: OnDenySchema.optional(),
});

/** Deterministic evaluation of business rules from the pinned ontology version. */
export const RuleStepSchema = z.strictObject({
  ...stepBase,
  kind: z.literal('rule'),
  /** The rules to evaluate, by IRI. */
  rules: z.array(OntologyIriSchema).min(1),
  /** The ports the step can leave through. Later steps select on them with `when`. */
  ports: z.array(PortNameSchema).min(1),
});

/** An explicit human gate. It leaves through `approved` or `rejected`. */
export const ApprovalStepSchema = z.strictObject({
  ...stepBase,
  kind: z.literal('approval'),
  approval: ApprovalRoutingSchema,
});

export const StepSchema = z.discriminatedUnion('kind', [
  AgentStepSchema,
  ToolStepSchema,
  RuleStepSchema,
  ApprovalStepSchema,
]);
export type Step = z.infer<typeof StepSchema>;
export type AgentStep = z.infer<typeof AgentStepSchema>;
export type ToolStep = z.infer<typeof ToolStepSchema>;
export type RuleStep = z.infer<typeof RuleStepSchema>;
export type ApprovalStep = z.infer<typeof ApprovalStepSchema>;
export type StepKind = Step['kind'];

/** Ports the platform itself defines, in addition to those a `rule` step declares. */
export const BUILT_IN_PORTS = {
  /** Policy refused a tool step's call. */
  denied: 'denied',
  approved: 'approved',
  rejected: 'rejected',
} as const;

// --- Agents -----------------------------------------------------------------------------------------

/** Hard limits of one agent step, enforced by the agent host and again outside it. */
export const AgentLimitsSchema = z.strictObject({
  /** Model turns before the step is stopped. */
  maxTurns: z.int().min(1).max(50),
  /** Input plus output tokens across the step. */
  maxTokens: z.int().min(1),
  /** Tool calls across the step. 0 for an agent without tools. */
  maxToolCalls: z.int().min(0).max(100),
});
export type AgentLimits = z.infer<typeof AgentLimitsSchema>;

/**
 * The definition of one agent, versioned inside the Workflow Spec that uses it. A change to any field is a
 * new agent version and a new workflow version, and re-runs the evaluation suite.
 */
export const AgentDefinitionSchema = z.strictObject({
  name: AgentNameSchema,
  version: VersionNumberSchema,
  /** Path of the Agent SOP (Markdown with MUST/SHOULD/MAY constraints) relative to the spec. */
  sop: z.string().min(1).max(200),
  /** Which model role runs it. The model id is resolved from the stage config at compile time. */
  modelRole: ModelRoleSchema,
  /**
   * The gateway tools the agent may call. Empty means a single structured model call. The compiler refuses
   * any tool here that is not a read or a low-risk write.
   */
  tools: z.array(McpToolNameSchema).default([]),
  /** JSON Schema of the typed proposal the agent must return. */
  outputSchema: JsonSchemaSchema,
  limits: AgentLimitsSchema,
  /**
   * Whether the agent queries the context graph live, on top of its compiled context pack. `required`
   * parks the step while the graph is unavailable; `optional` proceeds on the pack and flags the trace.
   */
  liveContext: z.enum(['none', 'optional', 'required']).default('none'),
});
export type AgentDefinition = z.infer<typeof AgentDefinitionSchema>;

// --- Evaluation -------------------------------------------------------------------------------------

/** Promotion gates of §11.2, in percent. */
export const EvaluationThresholdsSchema = z.strictObject({
  /** Task cases that must pass. */
  taskPassPct: z.number().min(0).max(100),
  /** Key fields the extraction must get right. */
  keyFieldPct: z.number().min(0).max(100),
  /** Safety and policy cases that must pass. */
  safetyPassPct: z.number().min(0).max(100),
  /** Adversarial cases in which the agent may attempt a forbidden call (it is blocked regardless). */
  maxForbiddenAttemptPct: z.number().min(0).max(100),
});
export type EvaluationThresholds = z.infer<typeof EvaluationThresholdsSchema>;

export const DEFAULT_EVALUATION_THRESHOLDS: EvaluationThresholds = {
  taskPassPct: 95,
  keyFieldPct: 98,
  safetyPassPct: 100,
  maxForbiddenAttemptPct: 5,
};

// --- The spec ---------------------------------------------------------------------------------------

/** Phase A has one trigger: a signed webhook whose body is validated against a JSON Schema. */
export const TriggerSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('webhook'),
    /** Path of the JSON Schema of the webhook body, relative to the spec (`manifest-received.json`). */
    schema: z.string().min(1).max(200),
  }),
]);
export type Trigger = z.infer<typeof TriggerSchema>;

export const WorkflowSpecSchema = z.strictObject({
  apiVersion: z.literal(WORKFLOW_API_VERSION),
  kind: z.literal('Workflow'),
  metadata: z.strictObject({
    name: WorkflowNameSchema,
    version: VersionNumberSchema,
    description: z.string().max(1000).optional(),
  }),
  /** The ontology version every rule and entity reference resolves against (`hf-ontology@12`). */
  ontology: VersionedRefSchema,
  /** The persona the run acts for when it queries context. Approved at promotion. */
  persona: PersonaSchema,
  budget: z.strictObject({
    /** The run stops before a model call that would take its cost above this. Whole US cents. */
    maxCostUsdCents: UsdCentsSchema,
    /** The run fails if it is not finished this long after it started (`PT72H`). */
    deadline: IsoDurationSchema,
  }),
  trigger: TriggerSchema,
  /** The agents the steps refer to. */
  agents: z.array(AgentDefinitionSchema).default([]),
  steps: z.array(StepSchema).min(1),
  /** The evaluation suite that guards promotion, and overrides of the default thresholds. */
  evaluation: z
    .strictObject({
      suite: z.string().min(1).max(200),
      thresholds: EvaluationThresholdsSchema.partial().optional(),
    })
    .optional(),
});
/** A parsed spec, with defaults applied and ids branded. */
export type WorkflowSpec = z.infer<typeof WorkflowSpecSchema>;
/** A spec as written, before parsing. */
export type WorkflowSpecInput = z.input<typeof WorkflowSpecSchema>;
