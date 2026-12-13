import { z } from 'zod';
import {
  ApprovalDecisionSchema,
  ApprovalRequestSchema,
  ApprovalStateSchema,
  ApprovalVerdictSchema,
} from './approval.ts';
import { CompileIssueSchema, ReleaseBundleSchema } from './bundle.ts';
import {
  ContextAnswerSchema,
  ContextQueryRequestSchema,
  OntologyElementSchema,
  OntologyIriSchema,
  OntologyLayerSchema,
  OntologyVersionSchema,
  ReviewStateSchema,
} from './context.ts';
import { ErrorCodeSchema } from './errors.ts';
import { RunEventSchema } from './events.ts';
import {
  ApprovalIdSchema,
  ConnectionIdSchema,
  EnvironmentSchema,
  McpToolNameSchema,
  RunIdSchema,
  StepIdSchema,
  VersionNumberSchema,
  WorkflowNameSchema,
} from './ids.ts';
import { MicroUsdSchema } from './money.ts';
import {
  CustomPolicyPipelineSchema,
  PolicyDecisionRecordSchema,
  PolicyKindSchema,
  PolicyRecordSchema,
  PolicyVariantSchema,
  VariantSelectionSchema,
} from './policy.ts';
import { IsoDateTimeSchema, JsonObjectSchema, JsonValueSchema, Sha256HexSchema } from './primitives.ts';
import {
  ConnectionSchema,
  EvaluationResultSchema,
  MembershipSchema,
  RunStatusSchema,
  RunSummarySchema,
  StepRecordSchema,
  TenantSchema,
  WorkflowSchema,
  WorkflowVersionSchema,
} from './registry.ts';
import { ToolDescriptorSchema } from './tools.ts';
import { WorkflowSpecSchema } from './workflow-spec.ts';

/**
 * The Phase A REST API between the web app and the control plane, as one table (`routes`) that the server
 * registers from and the client calls through.
 *
 * The tenant is never a path, query or body field: it comes from the verified token, and the caller's
 * membership is reloaded on every request. An id that belongs to another tenant answers `not_found`.
 * Errors answer with `ErrorBodySchema` and the status of `ERROR_HTTP_STATUS`.
 */

// --- Shared pieces ----------------------------------------------------------------------------------

/** Query-string numbers arrive as text. */
const queryInt = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

const PageQuery = {
  /** Page size. */
  limit: queryInt(1, 200).default(50),
  /** Opaque cursor from the previous page's `nextCursor`. */
  cursor: z.string().min(1).optional(),
};

const WorkflowParams = z.object({ name: WorkflowNameSchema });
const WorkflowVersionParams = z.object({
  name: WorkflowNameSchema,
  version: z.coerce.number().pipe(VersionNumberSchema),
});
const RunParams = z.object({ runId: RunIdSchema });
const ApprovalParams = z.object({ approvalId: ApprovalIdSchema });

const Empty = z.object({});

// --- Session ----------------------------------------------------------------------------------------

export const MeResponseSchema = z.object({
  tenant: TenantSchema,
  membership: MembershipSchema,
  environments: z.array(EnvironmentSchema),
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

// --- Connect ----------------------------------------------------------------------------------------

export const CreateConnectionRequestSchema = z.object({
  environment: EnvironmentSchema,
  /** Id of a connector in the catalogue. A tenant cannot supply an endpoint of its own. */
  connector: z.string().min(1).max(60),
  displayName: z.string().min(1).max(120),
});

export const CreateConnectionResponseSchema = z.object({
  connection: ConnectionSchema,
  /** Where to send the user for OAuth consent. The credential goes from the provider to the vault. */
  consentUrl: z.url().optional(),
});

export const TestConnectionRequestSchema = z.object({
  /** A read tool of the connection. Writes cannot be tested from here. */
  tool: McpToolNameSchema,
  input: JsonObjectSchema,
});

export const TestConnectionResponseSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.int().nonnegative(),
  /** The tool's result, shown once to the person who ran the test and not stored. */
  result: JsonValueSchema.optional(),
  error: z.object({ code: ErrorCodeSchema, message: z.string() }).optional(),
});

// --- Understand -------------------------------------------------------------------------------------

export const ReviewElementRequestSchema = z.object({
  iri: OntologyIriSchema,
  verdict: z.enum(['approve', 'reject']),
  /** Changes the reviewer made to the drafted text before approving. Core elements cannot be edited. */
  edit: z
    .object({
      label: z.string().min(1).max(120).optional(),
      description: z.string().max(2000).optional(),
      statement: z.string().min(1).max(2000).optional(),
    })
    .optional(),
});

// --- Describe ---------------------------------------------------------------------------------------

/** A Workflow Spec with the text of the SOPs its agents refer to. This is what an author edits. */
export const WorkflowDraftSchema = z.object({
  spec: WorkflowSpecSchema,
  /** SOP path, as written in an agent definition's `sop`, to its Markdown text. */
  sops: z.record(z.string().min(1), z.string()),
});
export type WorkflowDraft = z.infer<typeof WorkflowDraftSchema>;

export const DraftWorkflowRequestSchema = z.object({
  /** The task in the author's words. */
  description: z.string().min(1).max(4000),
});

export const DraftWorkflowResponseSchema = z.object({
  draft: WorkflowDraftSchema,
  /** What the validator found in the draft. Nothing drafted runs without a person's review. */
  issues: z.array(CompileIssueSchema),
});

export const SaveWorkflowResponseSchema = z.object({
  version: WorkflowVersionSchema,
  issues: z.array(CompileIssueSchema),
});

export const CompileResponseSchema = z.object({
  /** True when there is no issue of severity `error`. */
  ok: z.boolean(),
  issues: z.array(CompileIssueSchema),
  /** Present when `ok`. Compiling the same version twice gives the same hash. */
  bundleHash: Sha256HexSchema.optional(),
});

export const PromoteWorkflowRequestSchema = z.object({ to: z.enum(['test', 'prod']) });

// --- Govern -----------------------------------------------------------------------------------------

export const SelectVariantRequestSchema = z.object({
  tool: McpToolNameSchema,
  variantId: z.string().min(1).max(80),
  /** The verification report the person had open when confirming. Recorded with the choice. */
  reportShownRef: z.string().min(1),
});

export const DraftCustomPolicyRequestSchema = z.object({
  /** The rule in one sentence: "A weight correction that lowers the declared weight needs approval." */
  sentence: z.string().min(1).max(1000),
  /** The tools it applies to, picked from the gateway's tool list. */
  tools: z.array(McpToolNameSchema).min(1),
});

// --- Run --------------------------------------------------------------------------------------------

export const StartRunRequestSchema = z.object({
  environment: EnvironmentSchema,
  workflow: WorkflowNameSchema,
  /** Defaults to the version live in the environment. */
  version: VersionNumberSchema.optional(),
  /** The trigger payload, validated against the trigger's JSON Schema. */
  input: JsonObjectSchema,
});

export const RunEventsResponseSchema = z.object({
  events: z.array(RunEventSchema),
  /** Pass as `after` in the next request. */
  lastSeq: z.int().min(-1),
  /** True once the run is final and every event has been returned. */
  complete: z.boolean(),
});

// --- Approvals --------------------------------------------------------------------------------------

export const ApprovalDetailResponseSchema = z.object({
  approval: ApprovalRequestSchema,
  decision: ApprovalDecisionSchema.optional(),
  /** A hint for the inbox. The approval policy decides again when the decision is posted. */
  canDecide: z.boolean(),
  /** Why not, for example "You authored this workflow version." */
  cannotDecideReason: z.string().optional(),
});

export const DecideApprovalRequestSchema = z.object({
  verdict: ApprovalVerdictSchema,
  reason: z.string().min(1).max(1000),
});

// --- Learn ------------------------------------------------------------------------------------------

/** A run as the trace view shows it: each step with everything that happened inside it, in order. */
export const RunTraceSchema = z.object({
  run: RunSummarySchema,
  /** Events that belong to the run as a whole (started, parked, completed). */
  runEvents: z.array(RunEventSchema),
  steps: z.array(z.object({ step: StepRecordSchema, events: z.array(RunEventSchema) })),
});
export type RunTrace = z.infer<typeof RunTraceSchema>;

/** Result of walking a run's audit chain in the tenant's Object Lock bucket. */
export const AuditVerificationSchema = z.object({
  runId: RunIdSchema,
  /** True when every record's `prevHash` matches and the last hash equals the registry's. */
  verified: z.boolean(),
  recordCount: z.int().nonnegative(),
  /** The last hash of the chain as read from the bucket. */
  chainHash: Sha256HexSchema.optional(),
  /** The final hash the registry stored when the run ended. */
  registryHash: Sha256HexSchema.optional(),
  /** Index of the first record that does not fit, when not verified. */
  brokenAt: z.int().nonnegative().optional(),
  /** Until when the records cannot be changed or deleted by anyone. */
  retainUntil: IsoDateTimeSchema.optional(),
  verifiedAt: IsoDateTimeSchema,
});
export type AuditVerification = z.infer<typeof AuditVerificationSchema>;

export const RunCostSchema = z.object({
  runId: RunIdSchema,
  totalMicroUsd: MicroUsdSchema,
  steps: z.array(
    z.object({
      stepId: StepIdSchema,
      modelCalls: z.int().nonnegative(),
      inputTokens: z.int().nonnegative(),
      outputTokens: z.int().nonnegative(),
      toolCalls: z.int().nonnegative(),
      costMicroUsd: MicroUsdSchema,
    }),
  ),
});
export type RunCost = z.infer<typeof RunCostSchema>;

/**
 * A change the platform proposes from what runs showed: to a policy, to the context graph or to an agent's
 * instructions. A person accepts or rejects each one; nothing is applied automatically.
 */
export const ImprovementProposalSchema = z.object({
  proposalId: z.string().min(1),
  kind: z.enum(['policy', 'context', 'instruction']),
  title: z.string().min(1).max(200),
  /** What would change and what it would have changed in past runs. */
  summary: z.string().min(1).max(4000),
  /** The runs the proposal is drawn from. */
  evidenceRuns: z.array(RunIdSchema),
  status: z.enum(['proposed', 'accepted', 'rejected']),
  createdAt: IsoDateTimeSchema,
});
export type ImprovementProposal = z.infer<typeof ImprovementProposalSchema>;

// --- The route table --------------------------------------------------------------------------------

export type HttpMethod = 'GET' | 'POST' | 'PUT';

/** The product journey a route belongs to. The web app's navigation follows it. */
export type Journey =
  'session' | 'connect' | 'understand' | 'describe' | 'agents' | 'govern' | 'run' | 'approvals' | 'learn';

export interface RouteDefinition {
  method: HttpMethod;
  /** Path with `:name` parameters. Every parameter is a key of `params`. */
  path: `/api/${string}`;
  journey: Journey;
  summary: string;
  params?: z.ZodObject;
  query?: z.ZodObject;
  body?: z.ZodType;
  response: z.ZodType;
}

export const routes = {
  // Session
  me: {
    method: 'GET',
    path: '/api/me',
    journey: 'session',
    summary: 'The signed-in user, their tenant and their roles.',
    response: MeResponseSchema,
  },

  // Connect
  listConnections: {
    method: 'GET',
    path: '/api/connections',
    journey: 'connect',
    summary: 'Connections of the tenant. No secret is ever returned.',
    query: z.object({ environment: EnvironmentSchema.optional() }),
    response: z.object({ connections: z.array(ConnectionSchema) }),
  },
  createConnection: {
    method: 'POST',
    path: '/api/connections',
    journey: 'connect',
    summary: 'Connect a system from the connector catalogue.',
    body: CreateConnectionRequestSchema,
    response: CreateConnectionResponseSchema,
  },
  testConnection: {
    method: 'POST',
    path: '/api/connections/:connectionId/test',
    journey: 'connect',
    summary: 'Call one read tool of the connection through the gateway.',
    params: z.object({ connectionId: ConnectionIdSchema }),
    body: TestConnectionRequestSchema,
    response: TestConnectionResponseSchema,
  },
  listTools: {
    method: 'GET',
    path: '/api/tools',
    journey: 'connect',
    summary: 'The tools the gateway of an environment lists.',
    query: z.object({ environment: EnvironmentSchema }),
    response: z.object({ tools: z.array(ToolDescriptorSchema) }),
  },

  // Understand
  listOntologyElements: {
    method: 'GET',
    path: '/api/ontology/elements',
    journey: 'understand',
    summary: 'Ontology elements of the working draft, core and extensions.',
    query: z.object({ layer: OntologyLayerSchema.optional(), state: ReviewStateSchema.optional() }),
    response: z.object({ elements: z.array(OntologyElementSchema) }),
  },
  reviewOntologyElement: {
    method: 'POST',
    path: '/api/ontology/elements/review',
    journey: 'understand',
    summary: 'Approve, edit or reject one drafted extension element.',
    body: ReviewElementRequestSchema,
    response: z.object({ element: OntologyElementSchema }),
  },
  listOntologyVersions: {
    method: 'GET',
    path: '/api/ontology/versions',
    journey: 'understand',
    summary: 'Approved ontology versions, newest first.',
    response: z.object({ versions: z.array(OntologyVersionSchema) }),
  },
  publishOntologyVersion: {
    method: 'POST',
    path: '/api/ontology/versions',
    journey: 'understand',
    summary: 'Freeze the approved elements as the next version and upload it to the test graph.',
    body: Empty,
    response: z.object({ version: OntologyVersionSchema }),
  },
  promoteOntologyVersion: {
    method: 'POST',
    path: '/api/ontology/versions/:version/promote',
    journey: 'understand',
    summary: 'Upload a version to the prod graph, after the evaluation suites passed on it in test.',
    params: z.object({ version: z.coerce.number().pipe(VersionNumberSchema) }),
    body: Empty,
    response: z.object({ version: OntologyVersionSchema }),
  },
  queryContext: {
    method: 'POST',
    path: '/api/context/query',
    journey: 'understand',
    summary: 'Ask the context graph a question as a persona.',
    body: ContextQueryRequestSchema,
    response: ContextAnswerSchema,
  },

  // Describe
  draftWorkflow: {
    method: 'POST',
    path: '/api/workflows/draft',
    journey: 'describe',
    summary: 'Draft a Workflow Spec and its SOPs from a description. Nothing is saved.',
    body: DraftWorkflowRequestSchema,
    response: DraftWorkflowResponseSchema,
  },
  listWorkflows: {
    method: 'GET',
    path: '/api/workflows',
    journey: 'describe',
    summary: 'Workflows of the tenant.',
    response: z.object({ workflows: z.array(WorkflowSchema) }),
  },
  createWorkflow: {
    method: 'POST',
    path: '/api/workflows',
    journey: 'describe',
    summary: 'Save a draft as a new workflow, or as the next draft version of an existing one.',
    body: WorkflowDraftSchema,
    response: SaveWorkflowResponseSchema,
  },
  getWorkflow: {
    method: 'GET',
    path: '/api/workflows/:name',
    journey: 'describe',
    summary: 'One workflow with its versions.',
    params: WorkflowParams,
    response: z.object({ workflow: WorkflowSchema, versions: z.array(WorkflowVersionSchema) }),
  },
  getWorkflowVersion: {
    method: 'GET',
    path: '/api/workflows/:name/versions/:version',
    journey: 'describe',
    summary: 'One version with its spec and SOPs.',
    params: WorkflowVersionParams,
    response: z.object({ version: WorkflowVersionSchema, draft: WorkflowDraftSchema }),
  },
  updateWorkflowVersion: {
    method: 'PUT',
    path: '/api/workflows/:name/versions/:version',
    journey: 'describe',
    summary: 'Replace the spec and SOPs of a version that is still a draft.',
    params: WorkflowVersionParams,
    body: WorkflowDraftSchema,
    response: SaveWorkflowResponseSchema,
  },
  compileWorkflowVersion: {
    method: 'POST',
    path: '/api/workflows/:name/versions/:version/compile',
    journey: 'describe',
    summary: 'Validate and compile a version. Returns the issues, and the bundle hash if it compiled.',
    params: WorkflowVersionParams,
    body: Empty,
    response: CompileResponseSchema,
  },
  promoteWorkflowVersion: {
    method: 'POST',
    path: '/api/workflows/:name/versions/:version/promote',
    journey: 'describe',
    summary: 'Move a compiled version to test, or a tested version to prod.',
    params: WorkflowVersionParams,
    body: PromoteWorkflowRequestSchema,
    response: z.object({ version: WorkflowVersionSchema }),
  },

  // Agents
  getBundle: {
    method: 'GET',
    path: '/api/workflows/:name/versions/:version/bundle',
    journey: 'agents',
    summary: 'The compiled release bundle: state machine, agent configurations, tool bindings, manifest.',
    params: WorkflowVersionParams,
    response: z.object({ bundle: ReleaseBundleSchema }),
  },
  listEvaluations: {
    method: 'GET',
    path: '/api/workflows/:name/versions/:version/evaluations',
    journey: 'agents',
    summary: 'Evaluation runs of a version, newest first.',
    params: WorkflowVersionParams,
    response: z.object({ evaluations: z.array(EvaluationResultSchema) }),
  },
  startEvaluation: {
    method: 'POST',
    path: '/api/workflows/:name/versions/:version/evaluations',
    journey: 'agents',
    summary: 'Run the version’s evaluation suite in the test environment.',
    params: WorkflowVersionParams,
    body: Empty,
    response: z.object({ evaluation: EvaluationResultSchema }),
  },

  // Govern
  listPolicies: {
    method: 'GET',
    path: '/api/policies',
    journey: 'govern',
    summary: 'The tenant’s policies, each with its assurance label.',
    query: z.object({ kind: PolicyKindSchema.optional() }),
    response: z.object({ policies: z.array(PolicyRecordSchema) }),
  },
  listPolicyVariants: {
    method: 'GET',
    path: '/api/policies/variants',
    journey: 'govern',
    summary: 'The variants the tenant’s pack offers per tool, and the tenant’s current choices.',
    response: z.object({
      variants: z.array(PolicyVariantSchema),
      selections: z.array(VariantSelectionSchema),
    }),
  },
  selectPolicyVariant: {
    method: 'POST',
    path: '/api/policies/variants/select',
    journey: 'govern',
    summary: 'Choose a variant for a tool. It enforces on test at once.',
    body: SelectVariantRequestSchema,
    response: z.object({ selection: VariantSelectionSchema, policy: PolicyRecordSchema }),
  },
  draftCustomPolicy: {
    method: 'POST',
    path: '/api/policies/custom',
    journey: 'govern',
    summary: 'Start the custom-policy pipeline from a sentence: draft, validate, prove, replay.',
    body: DraftCustomPolicyRequestSchema,
    response: z.object({ pipeline: CustomPolicyPipelineSchema }),
  },
  getCustomPolicy: {
    method: 'GET',
    path: '/api/policies/custom/:pipelineId',
    journey: 'govern',
    summary: 'The state of one custom-policy pipeline.',
    params: z.object({ pipelineId: z.string().min(1) }),
    response: z.object({ pipeline: CustomPolicyPipelineSchema }),
  },
  confirmCustomPolicy: {
    method: 'POST',
    path: '/api/policies/custom/:pipelineId/confirm',
    journey: 'govern',
    summary: 'Confirm a custom policy whose checks passed. It enforces on test at once.',
    params: z.object({ pipelineId: z.string().min(1) }),
    body: Empty,
    response: z.object({ pipeline: CustomPolicyPipelineSchema, policy: PolicyRecordSchema.optional() }),
  },
  listDecisions: {
    method: 'GET',
    path: '/api/policies/decisions',
    journey: 'govern',
    summary: 'Allow and deny decisions on tool calls, newest first.',
    query: z.object({
      environment: EnvironmentSchema,
      runId: RunIdSchema.optional(),
      tool: McpToolNameSchema.optional(),
      effect: z.enum(['allow', 'deny']).optional(),
      ...PageQuery,
    }),
    response: z.object({ decisions: z.array(PolicyDecisionRecordSchema), nextCursor: z.string().optional() }),
  },

  // Run
  startRun: {
    method: 'POST',
    path: '/api/runs',
    journey: 'run',
    summary: 'Start a run by hand. Admission applies as for a webhook.',
    body: StartRunRequestSchema,
    response: z.object({ run: RunSummarySchema }),
  },
  listRuns: {
    method: 'GET',
    path: '/api/runs',
    journey: 'run',
    summary: 'Runs, newest first.',
    query: z.object({
      environment: EnvironmentSchema.optional(),
      status: RunStatusSchema.optional(),
      workflow: WorkflowNameSchema.optional(),
      ...PageQuery,
    }),
    response: z.object({ runs: z.array(RunSummarySchema), nextCursor: z.string().optional() }),
  },
  getRun: {
    method: 'GET',
    path: '/api/runs/:runId',
    journey: 'run',
    summary: 'One run with its steps.',
    params: RunParams,
    response: z.object({ run: RunSummarySchema, steps: z.array(StepRecordSchema) }),
  },
  listRunEvents: {
    method: 'GET',
    path: '/api/runs/:runId/events',
    journey: 'run',
    summary: 'Events of a run after a sequence number, for the live timeline.',
    params: RunParams,
    query: z.object({
      /** Return events with a sequence number above this. Omit to start from the beginning. */
      after: queryInt(-1, Number.MAX_SAFE_INTEGER).default(-1),
      limit: queryInt(1, 500).default(200),
    }),
    response: RunEventsResponseSchema,
  },
  cancelRun: {
    method: 'POST',
    path: '/api/runs/:runId/cancel',
    journey: 'run',
    summary: 'Cancel a run. Committed writes are compensated.',
    params: RunParams,
    body: z.object({ reason: z.string().min(1).max(500) }),
    response: z.object({ run: RunSummarySchema }),
  },

  // Approvals
  listApprovals: {
    method: 'GET',
    path: '/api/approvals',
    journey: 'approvals',
    summary: 'The approval inbox: requests the caller’s roles may see.',
    query: z.object({ state: ApprovalStateSchema.optional() }),
    response: z.object({ approvals: z.array(ApprovalRequestSchema) }),
  },
  getApproval: {
    method: 'GET',
    path: '/api/approvals/:approvalId',
    journey: 'approvals',
    summary: 'One request with the exact action, the reason and the evidence.',
    params: ApprovalParams,
    response: ApprovalDetailResponseSchema,
  },
  decideApproval: {
    method: 'POST',
    path: '/api/approvals/:approvalId/decision',
    journey: 'approvals',
    summary: 'Approve or reject. The approval policy checks role, limit and separation of duties.',
    params: ApprovalParams,
    body: DecideApprovalRequestSchema,
    response: z.object({ approval: ApprovalRequestSchema, decision: ApprovalDecisionSchema }),
  },

  // Learn
  getRunTrace: {
    method: 'GET',
    path: '/api/runs/:runId/trace',
    journey: 'learn',
    summary: 'Every step, model call, tool call, decision, approval and context reference of a run.',
    params: RunParams,
    response: RunTraceSchema,
  },
  verifyRunAudit: {
    method: 'GET',
    path: '/api/runs/:runId/audit',
    journey: 'learn',
    summary: 'Walk the run’s audit chain and compare it with the hash in the registry.',
    params: RunParams,
    response: AuditVerificationSchema,
  },
  getRunCost: {
    method: 'GET',
    path: '/api/runs/:runId/cost',
    journey: 'learn',
    summary: 'Cost of a run, per step.',
    params: RunParams,
    response: RunCostSchema,
  },
  listImprovements: {
    method: 'GET',
    path: '/api/improvements',
    journey: 'learn',
    summary: 'Improvement proposals drawn from runs.',
    response: z.object({ proposals: z.array(ImprovementProposalSchema) }),
  },
  decideImprovement: {
    method: 'POST',
    path: '/api/improvements/:proposalId/decision',
    journey: 'learn',
    summary: 'Accept or reject one proposal.',
    params: z.object({ proposalId: z.string().min(1) }),
    body: z.object({ verdict: z.enum(['accept', 'reject']), reason: z.string().max(1000).optional() }),
    response: z.object({ proposal: ImprovementProposalSchema }),
  },
} as const satisfies Record<string, RouteDefinition>;

export type RouteName = keyof typeof routes;

type PartOf<Name extends RouteName, Part extends 'params' | 'query' | 'body'> =
  (typeof routes)[Name] extends Record<Part, infer Schema extends z.ZodType> ? Schema : never;

/** What a client passes for a route's path parameters, query or body (before parsing). */
export type RouteInput<Name extends RouteName, Part extends 'params' | 'query' | 'body'> = z.input<
  PartOf<Name, Part>
>;
/** What a server handler receives for a route's path parameters, query or body (after parsing). */
export type RouteOutput<Name extends RouteName, Part extends 'params' | 'query' | 'body'> = z.infer<
  PartOf<Name, Part>
>;
/** The parsed response of a route. */
export type RouteResponse<Name extends RouteName> = z.infer<(typeof routes)[Name]['response']>;

/** Fills the `:name` parameters of a route path. */
export function buildPath(path: string, params: Readonly<Record<string, string | number>> = {}): string {
  return path.replace(/:([A-Za-z]+)/g, (_match, name: string) => {
    const value = params[name];
    if (value === undefined) {
      throw new TypeError(`Missing path parameter "${name}" for ${path}`);
    }
    return encodeURIComponent(String(value));
  });
}

// --- Webhook trigger --------------------------------------------------------------------------------

/**
 * The public trigger endpoint, outside `/api`: `POST /hooks/:hookId`. `hookId` is an opaque id the control
 * plane created for one workflow in one environment; the tenant is resolved from it, never from the body.
 *
 * The sender signs `<timestamp>.<raw body>` with the hook's secret using HMAC-SHA256 and sends the result
 * as `v1=<hex>`. A timestamp more than five minutes from the server's clock is refused.
 */
export const WEBHOOK = {
  path: '/hooks/:hookId',
  headers: { signature: 'x-bosun-signature', timestamp: 'x-bosun-timestamp' },
  signaturePrefix: 'v1=',
  toleranceSeconds: 300,
} as const;

/** Answer of the trigger endpoint: HTTP 202 with the id of the accepted run. */
export const TriggerAcceptedSchema = z.object({ runId: RunIdSchema });
export type TriggerAccepted = z.infer<typeof TriggerAcceptedSchema>;
