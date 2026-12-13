import { z } from 'zod';
import { OntologyIriSchema } from './context.ts';
import { payloadObjectPrefix } from './deployment.ts';
import {
  type Environment,
  EnvironmentSchema,
  LaneSchema,
  McpToolNameSchema,
  PolicyIdSchema,
  type RunId,
  RunIdSchema,
  StepIdSchema,
  type TenantId,
  TenantIdSchema,
  UserIdSchema,
  VersionNumberSchema,
} from './ids.ts';
import { IsoDateTimeSchema, JsonObjectSchema, type Sha256Hex, Sha256HexSchema } from './primitives.ts';

/**
 * Policy records (§6.6). Enforcement is done by the policy engine on each tenant gateway; these are the
 * registry's records of what is enforced there, where it came from and how far it was checked.
 */

/**
 * - `baseline`: platform policies every tenant gets: reads on connected sources, and the `forbid` policies
 *   that cap every tool at the pack's ceiling. A tenant cannot change them.
 * - `variant`: one of the pack's verified variants, selected by the tenant.
 * - `custom`: written by the tenant in plain language, through the custom-policy pipeline.
 */
export const PolicyKindSchema = z.enum(['baseline', 'variant', 'custom']);
export type PolicyKind = z.infer<typeof PolicyKindSchema>;

/**
 * How far a policy was checked before it enforces. Shown on every policy, and never rounded up.
 * - `verified`: properties proven over every call sequence in a session, by a pack engineer with Greenlight.
 * - `proven_per_call`: proven automatically for every possible input of one call: inside the pack's
 *   ceiling, has the stated property, cannot error.
 * - `analysed`: validated on create and replayed, but not proven. The label of a custom per-call rule while
 *   the proof job is not available.
 * - `tested`: a sequence rule, replayed against recorded and generated sequences under a verified ceiling.
 */
export const AssuranceLabelSchema = z.enum(['verified', 'proven_per_call', 'analysed', 'tested']);
export type AssuranceLabel = z.infer<typeof AssuranceLabelSchema>;

/** `cedar`: conditions on one call. `dogwood`: Cedar plus temporal conditions over the policy session. */
export const PolicyLanguageSchema = z.enum(['cedar', 'dogwood']);
export type PolicyLanguage = z.infer<typeof PolicyLanguageSchema>;

/** How the policy engine applies a policy. In `LOG_ONLY` every call succeeds whatever the policy says. */
export const EnforcementModeSchema = z.enum(['ENFORCE', 'LOG_ONLY']);
export type EnforcementMode = z.infer<typeof EnforcementModeSchema>;

/**
 * - `draft`: text exists; not on any engine.
 * - `awaiting_confirmation`: checks passed; waiting for the people who must confirm.
 * - `active`: on at least one environment's engine (see `activations`).
 * - `rejected`: a check failed or a person refused. Final.
 * - `retired`: replaced or withdrawn. Final.
 */
export const PolicyStatusSchema = z.enum(['draft', 'awaiting_confirmation', 'active', 'rejected', 'retired']);
export type PolicyStatus = z.infer<typeof PolicyStatusSchema>;

/** Reference to a version of a vertical pack. */
export const PackRefSchema = z.object({
  /** `freight-forwarding`. */
  name: z.string().min(1).max(60),
  version: VersionNumberSchema,
});
export type PackRef = z.infer<typeof PackRefSchema>;

/** Where a policy came from. */
export const PolicyProvenanceSchema = z.object({
  source: z.enum(['platform', 'pack', 'tenant']),
  /** The pack release, for `platform` and `pack`. */
  pack: PackRefSchema.optional(),
  /** The variant, for `pack`. */
  variantId: z.string().min(1).optional(),
  /** The tenant's sentence, for `tenant`. */
  sentence: z.string().min(1).optional(),
  /** Section of the written procedure the policy was drafted from. */
  procedureRef: z.string().min(1).optional(),
  /** Ontology rules the policy implements. */
  ontologyRules: z.array(OntologyIriSchema).optional(),
  /** Report of the verification run (pack policies), as an object key in the pack's release. */
  verificationReportRef: z.string().min(1).optional(),
  /** Report of the replay against recorded calls. */
  replayReportRef: z.string().min(1).optional(),
});
export type PolicyProvenance = z.infer<typeof PolicyProvenanceSchema>;

export const PolicyActivationSchema = z.object({
  environment: EnvironmentSchema,
  mode: EnforcementModeSchema,
  /** The id the policy engine gave the policy. Decision records refer to it. */
  enginePolicyId: z.string().min(1),
  activatedAt: IsoDateTimeSchema,
  activatedBy: UserIdSchema,
});
export type PolicyActivation = z.infer<typeof PolicyActivationSchema>;

export const PolicyRecordSchema = z.object({
  policyId: PolicyIdSchema,
  tenantId: TenantIdSchema,
  /** Short name shown in lists: "Re-weigh fees up to €500 per run". */
  title: z.string().min(1).max(200),
  kind: PolicyKindSchema,
  assurance: AssuranceLabelSchema,
  language: PolicyLanguageSchema,
  /** The policy text. At most 10 KB (engine limit). */
  text: z.string().min(1).max(10_240),
  textHash: Sha256HexSchema,
  /** The tools the policy is about. */
  tools: z.array(McpToolNameSchema),
  /**
   * What the policy says in plain language, for the people who confirm and audit it. For a custom policy,
   * the drafter's reading the owner confirmed; for a pack policy, the pack's title.
   */
  reading: z.string().min(1).max(2000).optional(),
  provenance: PolicyProvenanceSchema,
  status: PolicyStatusSchema,
  activations: z.array(PolicyActivationSchema),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type PolicyRecord = z.infer<typeof PolicyRecordSchema>;

// --- Pack variants ----------------------------------------------------------------------------------

/** One of the alternatives a pack offers for a sensitive tool, for example three limit levels. */
export const PolicyVariantSchema = z.object({
  /** Stable within the pack: `post-charge-run-500`. */
  variantId: z.string().min(1).max(80),
  pack: PackRefSchema,
  tool: McpToolNameSchema,
  title: z.string().min(1).max(200),
  /** What the variant permits, in plain language. */
  summary: z.string().min(1).max(2000),
  /** What was proven, as the verification report states it, assumptions included. */
  proofStatement: z.string().min(1).max(4000),
  language: PolicyLanguageSchema,
  text: z.string().min(1).max(10_240),
  /** The label the variant carries today. `verified` only once a verification report exists for the pack. */
  assurance: AssuranceLabelSchema,
  /** Values the variant fixes (`{ "perRunMinor": 50000, "currency": "EUR" }`). Compiled into durable limits. */
  parameters: JsonObjectSchema,
  verificationReportRef: z.string().min(1),
  replayReportRef: z.string().min(1),
});
export type PolicyVariant = z.infer<typeof PolicyVariantSchema>;

/** The tenant's choice of one variant for one tool, with who chose and what they were shown. */
export const VariantSelectionSchema = z.object({
  tenantId: TenantIdSchema,
  tool: McpToolNameSchema,
  variantId: z.string().min(1).max(80),
  pack: PackRefSchema,
  selectedBy: UserIdSchema,
  selectedAt: IsoDateTimeSchema,
  /** The verification report the person was shown when they confirmed. */
  reportShownRef: z.string().min(1),
});
export type VariantSelection = z.infer<typeof VariantSelectionSchema>;

// --- Decisions --------------------------------------------------------------------------------------

/**
 * One allow or deny of a tool call. Two sources write these: the policy engine's logs (copied by the
 * control plane, seconds to a minute after the call) and the request interceptor (run context, approval
 * token, durable limits, idempotency). The caller of a denied call is never told which policy denied it.
 */
export const PolicyDecisionRecordSchema = z.object({
  decisionId: z.string().min(1),
  tenantId: TenantIdSchema,
  environment: EnvironmentSchema,
  runId: RunIdSchema,
  stepId: StepIdSchema,
  tool: McpToolNameSchema,
  lane: LaneSchema,
  effect: z.enum(['allow', 'deny']),
  source: z.enum(['policy_engine', 'interceptor']),
  /** Registry ids of the determining policies, once the engine's record has been matched. Empty until then. */
  policyIds: z.array(PolicyIdSchema),
  /** For the timeline: "session total 54000 exceeds 50000". Never contains the tool input. */
  reason: z.string().max(500).optional(),
  /** The policy session the call was evaluated in. */
  sessionId: z.string().min(1),
  decidedAt: IsoDateTimeSchema,
  /** Sequence number of the run event (`tool.called`) the record was taken from, to link it to the timeline. */
  seq: z.int().nonnegative().optional(),
});
export type PolicyDecisionRecord = z.infer<typeof PolicyDecisionRecordSchema>;

// --- Custom policies (TD-24) ------------------------------------------------------------------------

/** `per_call`: a condition on one call. `sequence`: a count, sum or ordering across calls. */
export const CustomRuleClassSchema = z.enum(['per_call', 'sequence']);
export type CustomRuleClass = z.infer<typeof CustomRuleClassSchema>;

/** A finding of the engine's create-time validation. Any finding blocks. */
export const ValidationFindingSchema = z.object({
  kind: z.enum(['schema', 'overly_permissive', 'overly_restrictive', 'ineffective']),
  message: z.string().min(1),
});
export type ValidationFinding = z.infer<typeof ValidationFindingSchema>;

/** The four checks of the proof job. */
export const PROOF_CHECKS = ['never_errors', 'within_ceiling', 'has_property', 'changes_set'] as const;

export const ProofResultSchema = z.object({
  checks: z.array(
    z.object({
      check: z.enum(PROOF_CHECKS),
      /** A time-out counts as not proven and blocks. */
      outcome: z.enum(['passed', 'failed', 'timeout']),
      /** For a failed check, a concrete call that breaks it, and a sentence that explains it. */
      counterexample: z.object({ input: JsonObjectSchema, explanation: z.string().min(1) }).optional(),
    }),
  ),
  completedAt: IsoDateTimeSchema,
});
export type ProofResult = z.infer<typeof ProofResultSchema>;

/** What the candidate would have changed in the tenant's recorded calls. */
export const ReplayDifferenceSchema = z.object({
  sessionsReplayed: z.int().nonnegative(),
  /** Past calls that would now be denied. */
  newlyDenied: z.array(z.object({ runId: RunIdSchema, stepId: StepIdSchema, tool: McpToolNameSchema })),
  /** Past calls that were denied and would now be allowed. */
  newlyAllowed: z.array(z.object({ runId: RunIdSchema, stepId: StepIdSchema, tool: McpToolNameSchema })),
});
export type ReplayDifference = z.infer<typeof ReplayDifferenceSchema>;

/**
 * Where a replay's sessions came from: the tenant's own recorded calls of the environment (never another
 * tenant's), or, while it has none, the pack's synthetic sessions, labelled as such.
 */
export const ReplaySourceSchema = z.enum(['tenant_recordings', 'pack_fixtures']);
export type ReplaySource = z.infer<typeof ReplaySourceSchema>;

/**
 * What the candidate would have changed in recorded sessions, call by call. Unlike `ReplayDifference` it can
 * describe the pack's synthetic fixture sessions, which have no run id; `synthetic` says which kind was used.
 */
export const ReplayReportSchema = z.object({
  /** True when no recorded session of the tenant existed and the pack's synthetic sessions were replayed. */
  synthetic: z.boolean(),
  /** Which sessions were replayed; the same fact as `synthetic`, named. */
  source: ReplaySourceSchema,
  sessionsReplayed: z.int().nonnegative(),
  changes: z.array(
    z.object({
      sessionId: z.string().min(1),
      /** Position of the call in its session, from 0. */
      callIndex: z.int().nonnegative(),
      tool: z.string().min(1),
      change: z.enum(['newly_denied', 'newly_allowed']),
    }),
  ),
});
export type ReplayReport = z.infer<typeof ReplayReportSchema>;

// --- Recorded calls (TD-24) -------------------------------------------------------------------------

/**
 * The calls of a run as the interceptors record them for replay: one object per call the request interceptor let
 * through, `calls/<requestTag>.json`, and one per answer the gateway gave, `calls/<requestTag>.answer.json`, under
 * the run's payload prefix. They stay in the tenant's own prefix and under the bucket's retention; the control
 * plane indexes their keys and reads them, with the tenant's `reader` session, only to replay.
 *
 * Writes are create-only and keyed by the request tag (SHA-256 of the run context and the JSON-RPC id), which a
 * gateway retry of the same request repeats: the second write is a no-op. The ledger's claim relies on the same
 * tag being unique per request.
 */
export function recordedCallPrefix(tenantId: TenantId, environment: Environment, runId: RunId): string {
  return `${payloadObjectPrefix(tenantId, environment, runId)}calls/`;
}

/**
 * The `metric` field of the interceptor's log line for a call it could not record (D-035). A metric filter in the
 * pool counts these lines, because a failed recording never denies the call and would otherwise go unseen.
 */
export const CALL_RECORDING_FAILED_METRIC = 'CallRecordingFailed';

export function recordedCallKey(
  tenantId: TenantId,
  environment: Environment,
  runId: RunId,
  requestTag: Sha256Hex,
): string {
  return `${recordedCallPrefix(tenantId, environment, runId)}${requestTag}.json`;
}

export function recordedCallAnswerKey(
  tenantId: TenantId,
  environment: Environment,
  runId: RunId,
  requestTag: Sha256Hex,
): string {
  return `${recordedCallPrefix(tenantId, environment, runId)}${requestTag}.answer.json`;
}

/**
 * One tool call as it went on to the policy engine and the target. Never a header: no lane token, run context,
 * approval token or credential. `input` is what replay evaluates policies on.
 */
export const RecordedCallObjectSchema = z.strictObject({
  version: z.literal(1),
  tenantId: TenantIdSchema,
  environment: EnvironmentSchema,
  runId: RunIdSchema,
  stepId: StepIdSchema,
  requestTag: Sha256HexSchema,
  /** The policy session the call was evaluated in (the run id, or the run id and a generation). */
  policySessionId: z.string().min(1).max(128),
  tool: McpToolNameSchema,
  lane: LaneSchema,
  /** The arguments as sent on, the platform's idempotency key written in. */
  input: JsonObjectSchema,
  at: IsoDateTimeSchema,
  /**
   * Which interceptor wrote the record. The request interceptor writes it as it lets the call through; the
   * response interceptor writes it, create-only, when the request interceptor never saw the call, which happens
   * if the policy engine refuses a call before the request interceptor runs (their order is not documented).
   */
  recordedBy: z.enum(['request_interceptor', 'response_interceptor']),
});
export type RecordedCallObject = z.infer<typeof RecordedCallObjectSchema>;

/** The gateway's answer to a recorded call, as the response interceptor saw it. */
export const RecordedCallAnswerSchema = z.strictObject({
  version: z.literal(1),
  runId: RunIdSchema,
  requestTag: Sha256HexSchema,
  /**
   * `allow` or `deny` by the policy engine; `session_invalidated` when the engine refused the policy session
   * before evaluating the call, which therefore belongs to no session's history; `unknown` when the exchange
   * failed and the answer says nothing either way.
   */
  verdict: z.enum(['allow', 'deny', 'session_invalidated', 'unknown']),
  /** What came of the call: `success` only for a tool answer without an error; `not_sent` when it never left. */
  outcome: z.enum(['success', 'failed', 'unknown', 'not_sent']),
  answeredAt: IsoDateTimeSchema,
});
export type RecordedCallAnswer = z.infer<typeof RecordedCallAnswerSchema>;

/**
 * The bounded check of a custom policy (D-010, D-019): every request of a finite probe grid, evaluated with
 * the official evaluators against the pack's ceiling and against the drafted property. It is evidence, not a
 * proof, so `proven` is always false and a policy that passes is labelled `analysed`.
 */
export const BoundedCheckSchema = z.object({
  proven: z.literal(false),
  /** No probe was allowed by the tenant's policies with the candidate and denied by the pack's ceiling. */
  withinCeiling: z.boolean(),
  /** No probe was allowed by the tenant's policies with the candidate and denied by the drafted property. */
  hasProperty: z.boolean(),
  probesEvaluated: z.int().nonnegative(),
  counterexampleCount: z.int().nonnegative(),
  /** The smallest call that breaks the ceiling or the property, as the owner is shown it. */
  counterexample: z
    .object({
      check: z.enum(['within_ceiling', 'has_property']),
      tool: z.string().min(1),
      /** The lane of the probing caller, or `none` for a caller outside every lane. */
      lane: z.string().min(1),
      input: JsonObjectSchema,
      explanation: z.string().min(1),
    })
    .optional(),
  /** Why the check could not run, when it could not. A check that did not run blocks like a failure. */
  unsupported: z.array(z.string()),
  completedAt: IsoDateTimeSchema,
});
export type BoundedCheck = z.infer<typeof BoundedCheckSchema>;

export const PolicyConfirmationSchema = z.object({
  userId: UserIdSchema,
  confirmedAt: IsoDateTimeSchema,
  /** `after_soak` is the second confirmation of a single-operator tenant. */
  phase: z.enum(['initial', 'after_soak']),
});
export type PolicyConfirmation = z.infer<typeof PolicyConfirmationSchema>;

/**
 * - `drafted`: the policy, the property and the two readings exist.
 * - `blocked`: validation found something, or a proof check failed or timed out. Nothing was created in prod.
 * - `awaiting_confirmation`: every check passed; the owner sees the readings, proof and replay difference.
 * - `confirmed`: confirmed; the policy record exists and activation has started.
 * - `abandoned`: the owner withdrew it.
 */
export const CustomPolicyStateSchema = z.enum([
  'drafted',
  'blocked',
  'awaiting_confirmation',
  'confirmed',
  'abandoned',
]);
export type CustomPolicyState = z.infer<typeof CustomPolicyStateSchema>;

/** The record of one pass through the custom-policy pipeline: state, draft, validate, prove, replay, confirm. */
export const CustomPolicyPipelineSchema = z.object({
  pipelineId: z.string().min(1),
  tenantId: TenantIdSchema,
  /** The rule as the owner wrote it. */
  sentence: z.string().min(1).max(1000),
  /** The tools the owner picked for it. */
  tools: z.array(McpToolNameSchema).min(1),
  ruleClass: CustomRuleClassSchema,
  /** The policy drafted from the sentence, and what it says in plain language. */
  draftedPolicy: z.object({
    language: PolicyLanguageSchema,
    text: z.string().min(1),
    reading: z.string().min(1),
  }),
  /**
   * The property the policy must have, drafted from the same sentence in a separate model call, and its
   * reading. Two formalisations that agree are the evidence that the sentence was understood.
   */
  draftedProperty: z.object({ text: z.string().min(1), reading: z.string().min(1) }),
  validationFindings: z.array(ValidationFindingSchema),
  /** Absent for sequence rules and while the proof job is not available. */
  proof: ProofResultSchema.optional(),
  /** The bounded ceiling and property check that stands in for the proof while the proof job is not built. */
  boundedCheck: BoundedCheckSchema.optional(),
  /** Present when the replay ran on the tenant's own recorded runs. */
  replay: ReplayDifferenceSchema.optional(),
  /** The replay call by call, on recorded or (labelled) synthetic sessions. */
  replayReport: ReplayReportSchema.optional(),
  confirmations: z.array(PolicyConfirmationSchema),
  state: CustomPolicyStateSchema,
  /** The label the policy carries if confirmed: `proven_per_call` only with a passed proof. */
  assurance: AssuranceLabelSchema,
  /** The policy record, once confirmed. */
  policyId: PolicyIdSchema.optional(),
  createdBy: UserIdSchema,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type CustomPolicyPipeline = z.infer<typeof CustomPolicyPipelineSchema>;
