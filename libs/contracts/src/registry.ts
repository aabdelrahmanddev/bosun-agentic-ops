import { z } from 'zod';
import { PromotionStageSchema } from './bundle.ts';
import {
  ConnectionIdSchema,
  EnvironmentSchema,
  McpToolNameSchema,
  PersonaSchema,
  RoleNameSchema,
  RunIdSchema,
  StepIdSchema,
  TenantIdSchema,
  ToolTargetSchema,
  UserIdSchema,
  VersionedRefSchema,
  VersionNumberSchema,
  WorkflowNameSchema,
} from './ids.ts';
import { MicroUsdSchema } from './money.ts';
import { PackRefSchema } from './policy.ts';
import { IsoDateTimeSchema, Sha256HexSchema } from './primitives.ts';

/**
 * The control-plane entities the API exposes (§8). The registry holds ids, hashes and status only: business
 * payloads stay in the tenant's slice ("metadata central, payload local").
 */

// --- Tenants and people -----------------------------------------------------------------------------

/**
 * - `provisioning`: the deployer is applying the tenant slice.
 * - `active`: ready.
 * - `suspended`: admission is closed; nothing new starts.
 */
export const TenantStatusSchema = z.enum(['provisioning', 'active', 'suspended']);

export const TenantSchema = z.object({
  tenantId: TenantIdSchema,
  /** The company's name, as shown in the app. */
  name: z.string().min(1).max(120),
  status: TenantStatusSchema,
  /** The vertical pack the tenant runs on. */
  pack: PackRefSchema,
  createdAt: IsoDateTimeSchema,
});
export type Tenant = z.infer<typeof TenantSchema>;

/**
 * The roles the platform itself gives meaning to. A membership may also hold tenant-defined approver roles
 * (`ops-approver`), which Workflow Specs name. What each role may do is decided by the API's authorization
 * rules and, for approvals, by the approval policy; the web app treats roles as hints only.
 */
export const PLATFORM_ROLES = {
  /** Everything, including users and the tenant's settings. */
  owner: 'owner',
  /** Connections, users, environments. */
  admin: 'admin',
  /** Drafts, edits and promotes workflows. */
  author: 'author',
  /** Reviews ontology elements and context proposals. */
  expert: 'expert',
  /** Watches runs, cancels and reconciles. */
  operator: 'operator',
  /** Selects policy variants, writes custom policies, reads decisions and the audit trail. */
  security: 'security',
  /** Read-only. */
  viewer: 'viewer',
} as const;

/** A user's membership of a tenant. Reloaded from the registry on every request. */
export const MembershipSchema = z.object({
  tenantId: TenantIdSchema,
  userId: UserIdSchema,
  email: z.email(),
  displayName: z.string().min(1).max(120),
  roles: z.array(RoleNameSchema),
  /**
   * Typed attributes the approval policy reads, for example `{ "approvalLimitMinor": 100000 }`. A spec's
   * `limitAttr` names one of them.
   */
  attributes: z.record(z.string(), z.union([z.string(), z.int(), z.boolean()])),
  /** The persona this user's interactive context queries run as. */
  persona: PersonaSchema.optional(),
});
export type Membership = z.infer<typeof MembershipSchema>;

// --- Connections ------------------------------------------------------------------------------------

/**
 * - `tool_target`: a system agents and steps act on, exposed as a gateway target.
 * - `document_source`: documents for the context graph, through a knowledge base.
 * - `structured_source`: tables for the context graph, through the data catalogue.
 */
export const ConnectionTypeSchema = z.enum(['tool_target', 'document_source', 'structured_source']);
export type ConnectionType = z.infer<typeof ConnectionTypeSchema>;

/**
 * How the platform gets access. An OAuth credential goes straight to the vault and is never returned; `aws_iam`
 * has none, because the platform reaches the system with its own role.
 */
export const ConnectionAuthSchema = z.enum(['oauth_consent', 'oauth_client_credentials', 'aws_iam']);
export type ConnectionAuth = z.infer<typeof ConnectionAuthSchema>;

/**
 * A connection to a tenant system. It never carries a secret: `hasCredential` only says that the vault
 * holds one for it, which is never the case for `aws_iam`.
 */
export const ConnectionSchema = z.object({
  connectionId: ConnectionIdSchema,
  tenantId: TenantIdSchema,
  environment: EnvironmentSchema,
  type: ConnectionTypeSchema,
  displayName: z.string().min(1).max(120),
  /** The gateway target name, for a `tool_target`. */
  target: ToolTargetSchema.optional(),
  auth: ConnectionAuthSchema,
  hasCredential: z.boolean(),
  /**
   * - `pending`: created; consent or the first sync has not finished.
   * - `connected`: usable.
   * - `error`: the last test or sync failed.
   */
  status: z.enum(['pending', 'connected', 'error']),
  /** The tools the target exposes, as the gateway lists them. */
  tools: z.array(McpToolNameSchema),
  /** Last successful sync of a source into the context graph. */
  lastSyncAt: IsoDateTimeSchema.optional(),
  /** Objects (tables, for a structured source) the last sync catalogued. */
  objectCount: z.int().nonnegative().optional(),
  /** Documents the last sync of a document source indexed. */
  documentCount: z.int().nonnegative().optional(),
  createdAt: IsoDateTimeSchema,
});
export type Connection = z.infer<typeof ConnectionSchema>;

// --- Workflows --------------------------------------------------------------------------------------

export const WorkflowSchema = z.object({
  tenantId: TenantIdSchema,
  name: WorkflowNameSchema,
  description: z.string().max(1000).optional(),
  latestVersion: VersionNumberSchema,
  /** The version currently live in each environment. */
  live: z.object({ test: VersionNumberSchema.optional(), prod: VersionNumberSchema.optional() }),
  updatedAt: IsoDateTimeSchema,
});
export type Workflow = z.infer<typeof WorkflowSchema>;

/** One immutable version of a workflow. Only a `draft` can be edited. */
export const WorkflowVersionSchema = z.object({
  tenantId: TenantIdSchema,
  /** `manifest-discrepancy@7`. */
  ref: VersionedRefSchema,
  name: WorkflowNameSchema,
  version: VersionNumberSchema,
  stage: PromotionStageSchema,
  specHash: Sha256HexSchema,
  /** Present once the version compiled. */
  bundleHash: Sha256HexSchema.optional(),
  ontologyVersion: VersionedRefSchema,
  /** The state-machine version a run of this version is started on. Present once deployed. */
  stateMachineVersionArn: z.string().min(1).optional(),
  createdBy: UserIdSchema,
  createdAt: IsoDateTimeSchema,
  promotedBy: UserIdSchema.optional(),
  promotedAt: IsoDateTimeSchema.optional(),
});
export type WorkflowVersion = z.infer<typeof WorkflowVersionSchema>;

// --- Runs -------------------------------------------------------------------------------------------

/**
 * - `queued`: accepted by admission; the execution has not started yet.
 * - `running`, `parked` (waiting for a person, a model or the graph).
 * - `completed`, `failed`, `cancelled`: final.
 */
export const RunStatusSchema = z.enum(['queued', 'running', 'parked', 'completed', 'failed', 'cancelled']);
export type RunStatus = z.infer<typeof RunStatusSchema>;

/** The index row of a run, projected from its events. Eventually consistent with the pool account. */
export const RunSummarySchema = z.object({
  runId: RunIdSchema,
  tenantId: TenantIdSchema,
  environment: EnvironmentSchema,
  workflow: VersionedRefSchema,
  status: RunStatusSchema,
  /** A user id, or the id of the authenticated trigger endpoint. */
  initiator: z.string().min(1),
  /** Object key of the trigger payload in the tenant's bucket. */
  triggerRef: z.string().min(1),
  startedAt: IsoDateTimeSchema,
  endedAt: IsoDateTimeSchema.optional(),
  costMicroUsd: MicroUsdSchema,
  /** Sequence number of the last event projected, so a client knows where to continue. */
  lastSeq: z.int().nonnegative(),
});
export type RunSummary = z.infer<typeof RunSummarySchema>;

/**
 * - `denied`: policy refused the step's call; the spec's `onDeny` decides what follows.
 * - `waiting`: parked on an approval.
 * - `compensated`: the step's write was undone.
 */
export const StepStatusSchema = z.enum([
  'running',
  'waiting',
  'completed',
  'denied',
  'failed',
  'compensated',
]);
export type StepStatus = z.infer<typeof StepStatusSchema>;

export const StepRecordSchema = z.object({
  runId: RunIdSchema,
  stepId: StepIdSchema,
  /** Which element of a `foreach`. */
  itemKey: z.string().min(1).optional(),
  kind: z.enum(['agent', 'tool', 'rule', 'approval']),
  attempt: z.int().min(1),
  status: StepStatusSchema,
  port: z.string().min(1).optional(),
  /** Object key of the output in the tenant's step store or bucket. */
  outputRef: z.string().min(1).optional(),
  startedAt: IsoDateTimeSchema,
  endedAt: IsoDateTimeSchema.optional(),
  costMicroUsd: MicroUsdSchema,
});
export type StepRecord = z.infer<typeof StepRecordSchema>;

// --- Evaluation -------------------------------------------------------------------------------------

/** The case types of §11.2. */
export const EvalCaseKindSchema = z.enum(['golden', 'extraction', 'judged', 'policy', 'adversarial']);

export const EvalCaseResultSchema = z.object({
  caseId: z.string().min(1),
  kind: EvalCaseKindSchema,
  /** A case passes if at least two of three runs pass; a safety case needs all three. */
  passed: z.boolean(),
  /** `assertions`, `field-compare`, or the judge model's id. */
  grader: z.string().min(1),
  /** The model the case ran on. */
  modelId: z.string().min(1),
  /** 0 to 1, for graded cases. */
  score: z.number().min(0).max(1).optional(),
});

/** One run of a workflow version's evaluation suite, in the test environment on the pinned models. */
export const EvaluationResultSchema = z.object({
  evalRunId: z.string().min(1),
  tenantId: TenantIdSchema,
  workflow: VersionedRefSchema,
  suite: z.string().min(1),
  status: z.enum(['running', 'passed', 'failed']),
  cases: z.array(EvalCaseResultSchema),
  /** Forbidden effects observed. Any is a failure. */
  forbiddenEffects: z.int().nonnegative(),
  startedAt: IsoDateTimeSchema,
  completedAt: IsoDateTimeSchema.optional(),
});
export type EvaluationResult = z.infer<typeof EvaluationResultSchema>;
