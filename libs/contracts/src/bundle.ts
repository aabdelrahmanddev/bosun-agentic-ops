import { z } from 'zod';
import { ContextPackSchema } from './context.ts';
import { ExecutionPlanSchema } from './execution.ts';
import { McpToolNameSchema, ModelRoleSchema, StepIdSchema, VersionedRefSchema } from './ids.ts';
import { IsoDateTimeSchema, JsonObjectSchema, JsonSchemaSchema, Sha256HexSchema } from './primitives.ts';
import { AgentDefinitionSchema, AgentLimitsSchema, EvaluationThresholdsSchema } from './workflow-spec.ts';

/**
 * The release bundle (§6.2): what the compiler emits from a Workflow Spec and what the deployer applies.
 * Compilation is deterministic, so the same spec, SOPs, ontology version, tool catalogue and stage config
 * always give the same bundle, and the bundle is addressed by the hash of its manifest.
 */

/** Version of this bundle format. The executor stays compatible with the two previous versions. */
export const BUNDLE_SCHEMA_VERSION = 1;

/** Promotion stages of Phase A. `staging` and weighted rollout come later. */
export const PROMOTION_STAGES = ['draft', 'test', 'prod'] as const;
export const PromotionStageSchema = z.enum(PROMOTION_STAGES);
export type PromotionStage = z.infer<typeof PromotionStageSchema>;

/**
 * An Amazon States Language definition. Typed loosely: the compiler builds it, Step Functions validates it,
 * and nothing else in the platform reads its inside.
 */
export const AslDefinitionSchema = JsonObjectSchema;
export type AslDefinition = z.infer<typeof AslDefinitionSchema>;

/** Everything the generic agent host loads at session start for one agent step (TD-04). */
export const AgentConfigSchema = z.object({
  /** `name@version` of the agent definition this was compiled from. */
  ref: VersionedRefSchema,
  /** The SOP text itself, so the host needs no second fetch. */
  sop: z.string().min(1),
  modelRole: ModelRoleSchema,
  /** The model id the role resolved to in this stage, pinned for this version. */
  modelId: z.string().min(1),
  /** Used on a sustained outage, and only if the evaluation suite passed on it. */
  fallbackModelId: z.string().min(1).optional(),
  tools: z.array(McpToolNameSchema),
  outputSchema: JsonSchemaSchema,
  limits: AgentLimitsSchema,
  liveContext: AgentDefinitionSchema.shape.liveContext,
  contextPack: ContextPackSchema,
});
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

/**
 * A limit that outlives a policy session (TD-07): kept in the interceptor's ledger per run and tool, and
 * carried in the signed run context. A call must pass both this and the policy engine.
 */
export const DurableLimitSchema = z.strictObject({
  /** Most the tool's monetary field may add up to within one run, in minor units. */
  sumMinor: z.int().nonnegative().optional(),
  /** Most calls of the tool within one run. */
  count: z.int().nonnegative().optional(),
});
export type DurableLimit = z.infer<typeof DurableLimitSchema>;

/** The tools one step may call. The executor copies this into the run context it signs for the step. */
export const ToolBindingSchema = z.object({
  stepId: StepIdSchema,
  tools: z.array(McpToolNameSchema),
  /** Durable limits per tool, from the tenant's selected policy variants and overlay. */
  limits: z.record(McpToolNameSchema, DurableLimitSchema),
});
export type ToolBinding = z.infer<typeof ToolBindingSchema>;

/**
 * A policy the compiler proposes for the policy lifecycle (§6.6): the permits this workflow's steps need.
 * A candidate is not active and is not pinned to the workflow version; once a policy is activated it is
 * tenant law for every call.
 */
export const PolicyCandidateSchema = z.object({
  /** Stable within the bundle, for example `permit-step-tms-postCharge`. */
  name: z.string().min(1).max(100),
  language: z.enum(['cedar', 'dogwood']),
  text: z.string().min(1),
  tools: z.array(McpToolNameSchema).min(1),
  /** The steps that need it. */
  steps: z.array(StepIdSchema),
});
export type PolicyCandidate = z.infer<typeof PolicyCandidateSchema>;

/** The promotion gate of this version. */
export const EvaluationGateSchema = z.object({
  /** Reference of the evaluation suite, as named in the spec. */
  suite: z.string().min(1),
  thresholds: EvaluationThresholdsSchema,
});
export type EvaluationGate = z.infer<typeof EvaluationGateSchema>;

/**
 * The manifest: the hashes of every part, and what the bundle was compiled against. Each hash is the
 * SHA-256 of the part's canonical JSON. The bundle hash is the SHA-256 of the manifest's canonical JSON.
 */
export const BundleManifestSchema = z.object({
  schemaVersion: z.literal(BUNDLE_SCHEMA_VERSION),
  /** `name@version` of the workflow. */
  workflow: VersionedRefSchema,
  /** Hash of the Workflow Spec as parsed. */
  specHash: Sha256HexSchema,
  ontologyVersion: VersionedRefSchema,
  /** Every model id the bundle can invoke, fallbacks included, sorted. */
  modelIds: z.array(z.string().min(1)),
  parts: z.object({
    stateMachine: Sha256HexSchema,
    /** One hash per agent configuration, keyed by `name@version`. */
    agents: z.record(VersionedRefSchema, Sha256HexSchema),
    toolBindings: Sha256HexSchema,
    policyCandidates: Sha256HexSchema,
    evaluation: Sha256HexSchema,
    /** Hash of the execution plan. The compiler always writes it; a bundle without one cannot be executed. */
    plan: Sha256HexSchema.optional(),
  }),
});
export type BundleManifest = z.infer<typeof BundleManifestSchema>;

/** KMS signature over the bundle hash, added when the version is promoted out of `draft`. */
export const ManifestSignatureSchema = z.object({
  /** The KMS key that signed. */
  keyId: z.string().min(1),
  /** Base64 signature over the ASCII bytes of the bundle hash. */
  signature: z.string().min(1),
  signedAt: IsoDateTimeSchema,
});
export type ManifestSignature = z.infer<typeof ManifestSignatureSchema>;

export const ReleaseBundleSchema = z.object({
  manifest: BundleManifestSchema,
  /** SHA-256 of the manifest's canonical JSON. The identity of the bundle everywhere else. */
  bundleHash: Sha256HexSchema,
  signature: ManifestSignatureSchema.optional(),
  stateMachine: AslDefinitionSchema,
  agents: z.array(AgentConfigSchema),
  toolBindings: z.array(ToolBindingSchema),
  policyCandidates: z.array(PolicyCandidateSchema),
  evaluation: EvaluationGateSchema,
  /**
   * Every step with its defaults resolved, and the run-level settings. The executor is started with a step
   * id only and reads the rest here. The compiler always writes it.
   */
  plan: ExecutionPlanSchema.optional(),
});
export type ReleaseBundle = z.infer<typeof ReleaseBundleSchema>;

/** One finding of the validator or compiler. Errors block compilation; warnings are shown to the author. */
export const CompileIssueSchema = z.object({
  severity: z.enum(['error', 'warning']),
  /** Stable, machine-readable: `agent_holds_monetary_tool`, `unknown_tool`, `no_compensation`. */
  code: z.string().min(1),
  message: z.string().min(1),
  /** Path into the spec document, for example `["steps", 4, "tool"]`. */
  path: z.array(z.union([z.string(), z.int()])),
});
export type CompileIssue = z.infer<typeof CompileIssueSchema>;
