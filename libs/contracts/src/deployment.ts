import { z } from 'zod';
import {
  DEMO_TENANTS,
  type Environment,
  EnvironmentSchema,
  type Lane,
  type Persona,
  type RunId,
  type TenantId,
  TenantIdSchema,
  type WorkflowName,
} from './ids.ts';
import type { Sha256Hex } from './primitives.ts';

/**
 * The deployment contract between `infra/` and the services: the stage configuration, the name of every
 * resource a service must find, and the environment variables of each deployable component.
 *
 * Nothing outside the stage configuration holds an account id, a Region or a model id. `infra/` builds
 * names with the functions here and passes them to the components as environment variables; a component
 * calls the same functions for names that depend on a tenant, which no environment variable can carry.
 */

// --- Stage configuration ----------------------------------------------------------------------------

/**
 * - `dev`: the build's own stage. May map the three account roles to one account.
 * - `demo`: the stage the demo runs on: a cell account, one pool account and a sandbox account.
 */
export const STAGES = ['dev', 'demo'] as const;
export const StageNameSchema = z.enum(STAGES);
export type StageName = z.infer<typeof StageNameSchema>;

export const AwsAccountIdSchema = z.string().regex(/^\d{12}$/, 'expected a 12-digit AWS account id');
export const AwsRegionSchema = z
  .string()
  .regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/, 'expected an AWS Region such as us-east-1');

/** The model behind one role, and the model used on a sustained outage of it. */
export const ModelBindingSchema = z.strictObject({
  /** A Bedrock inference-profile id. */
  modelId: z.string().min(1),
  /** Used only for a workflow whose evaluation suite also passed on it. */
  fallbackModelId: z.string().min(1),
});
export type ModelBinding = z.infer<typeof ModelBindingSchema>;

export const StageConfigSchema = z.strictObject({
  stage: StageNameSchema,
  region: AwsRegionSchema,
  /** The account for each role. The three may be the same account in `dev`. */
  accounts: z.strictObject({
    /** Control plane: API, registry, signing keys, run projector. */
    cell: AwsAccountIdSchema,
    /** Data plane: the tenant slices. */
    pool: AwsAccountIdSchema,
    /** The sandbox systems of record. */
    sandbox: AwsAccountIdSchema,
  }),
  /** The only place a model id is written. */
  models: z.strictObject({
    extract: ModelBindingSchema,
    agent: ModelBindingSchema,
  }),
  budget: z.strictObject({
    /** AWS Budgets limit for the stage, in whole US dollars per month. */
    monthlyUsd: z.int().positive(),
    /** Alert when actual spend passes these percentages of the limit. */
    actualAlertPct: z.array(z.int().min(1).max(100)).min(1),
    /** Alert when forecast spend passes these percentages of the limit. */
    forecastAlertPct: z.array(z.int().min(1).max(200)),
  }),
  /** Receives budget alerts and alarms; also the value of the `owner` tag. */
  ownerEmail: z.email(),
  /** Applied to every resource, in addition to `project`, `env` and `owner`. */
  tags: z.record(z.string().min(1).max(128), z.string().max(256)),
  /** The tenants whose slices the stage deploys. */
  tenants: z
    .array(z.strictObject({ id: TenantIdSchema, name: z.string().min(1).max(120) }))
    .min(1)
    .default([...DEMO_TENANTS]),
});
export type StageConfig = z.infer<typeof StageConfigSchema>;
export type StageConfigInput = z.input<typeof StageConfigSchema>;

// --- Tags -------------------------------------------------------------------------------------------

/**
 * Tag keys. `tenant` and `environment` are also the session-tag keys of a tenant-scoped session: IAM
 * policies in the pool account compare them with partition keys, object prefixes and resource tags. Only
 * the deployer writes them.
 */
export const TAG_KEYS = {
  project: 'project',
  /** The stage (`dev`, `demo`). */
  stage: 'env',
  owner: 'owner',
  tenant: 'bosun:tenant',
  /** The tenant environment (`test`, `prod`). */
  environment: 'bosun:environment',
} as const;

export const PROJECT_TAG_VALUE = 'workflow-os';

// --- Names ------------------------------------------------------------------------------------------
//
// AgentCore gateway names allow letters, digits and "-"; policy-engine and runtime names allow letters,
// digits and "_" (prior knowledge, 2026-12-13, not re-read on an AWS page; `infra` tests the synthesised
// names). Names are therefore built in two alphabets from the same parts.

const hyphenated = (...parts: readonly string[]) => parts.join('-');
const underscored = (...parts: readonly string[]) => parts.join('_').replaceAll('-', '_');

/** Prefix of every resource of a stage. */
export function resourcePrefix(stage: StageName): string {
  return hyphenated('bosun', stage);
}

/** The `iss` claim of run contexts and approval tokens issued by a stage's cell. */
export function cellIssuer(stage: StageName): string {
  return resourcePrefix(stage);
}

/** The deployable components. Each has a log group and an environment schema below. */
export const COMPONENTS = ['control-plane', 'executor', 'interceptor', 'agent-host', 'sandbox-tms'] as const;
export type Component = (typeof COMPONENTS)[number];

/** Log group of a component. Lines carry tenant, run and trace ids; tenants never read a group directly. */
export function logGroupName(stage: StageName, component: Component): string {
  return `/bosun/${stage}/${component}`;
}

// Cell account.

/** KMS aliases. The first three are asymmetric signing keys in the cell; the last encrypts pool data. */
export function kmsAliases(stage: StageName) {
  const prefix = `alias/${resourcePrefix(stage)}`;
  return {
    /** Signs run contexts. The executor may `Sign`; the interceptor holds the public key. */
    runContext: `${prefix}-run-context`,
    /** Signs approval tokens. Only the approval service may `Sign`. */
    approval: `${prefix}-approval`,
    /** Signs bundle manifests at promotion. */
    manifest: `${prefix}-manifest`,
    /** Encrypts the pool account's tables and bucket, with the tenant in the encryption context. */
    poolData: `${prefix}-pool-data`,
  } as const;
}

/** The cell's event bus that receives run events from pool accounts. */
export function runEventBusName(stage: StageName): string {
  return hyphenated(resourcePrefix(stage), 'run-events');
}

/** The queue between the event bus and the run projector. A fair queue keyed by tenant. */
export function runEventQueueName(stage: StageName): string {
  return hyphenated(resourcePrefix(stage), 'run-events');
}

/** The queue on which executors ask the approval service to open a request. */
export function approvalRequestQueueName(stage: StageName): string {
  return hyphenated(resourcePrefix(stage), 'approval-requests');
}

// Pool account, shared by its tenants.

/** The roles in a pool account that the control plane assumes. */
export const CROSS_ACCOUNT_ROLES = ['deployer', 'starter', 'reader'] as const;
export type CrossAccountRole = (typeof CROSS_ACCOUNT_ROLES)[number];

/**
 * - `deployer`: applies tenant slices and release bundles. The only principal that may change a gateway,
 *   a policy engine, an interceptor or a tenant tag.
 * - `starter`: starts and cancels executions, sends task results for approvals.
 * - `reader`: reads payloads and audit objects when an authorised user opens a run.
 */
export function crossAccountRoleName(stage: StageName, role: CrossAccountRole): string {
  return hyphenated(resourcePrefix(stage), role);
}

/** The role executors, interceptors and agent hosts assume, with tenant session tags, before touching tenant data. */
export function tenantSessionRoleName(stage: StageName): string {
  return hyphenated(resourcePrefix(stage), 'tenant-session');
}

export function roleArn(accountId: string, roleName: string): string {
  return `arn:aws:iam::${accountId}:role/${roleName}`;
}

/**
 * The step executor of one environment and the alias every state machine invokes, so that a deploy of the
 * executor does not change the ARN inside running definitions. The deployer substitutes the alias ARN for the
 * compiler's `ExecutorFunctionArn` placeholder.
 */
export function executorFunctionName(stage: StageName, environment: Environment): string {
  return hyphenated(resourcePrefix(stage), 'executor', environment);
}
export const EXECUTOR_ALIAS = 'live';

/** The role the deployer passes to every state machine of one environment. */
export function stateMachineRoleName(stage: StageName, environment: Environment): string {
  return hyphenated(resourcePrefix(stage), 'workflow', environment);
}

/** The idempotency ledger of one environment: entries, durable counters and burned approval nonces. */
export function ledgerTableName(stage: StageName, environment: Environment): string {
  return hyphenated(resourcePrefix(stage), 'ledger', environment);
}

/** Step inputs and outputs of one environment, and the per-run event sequence counter. */
export function stepStoreTableName(stage: StageName, environment: Environment): string {
  return hyphenated(resourcePrefix(stage), 'steps', environment);
}

/** The payload, trace and audit bucket of a pool account (Object Lock). Bucket names are global, hence the account and Region. */
export function dataBucketName(stage: StageName, accountId: string, region: string): string {
  return hyphenated(resourcePrefix(stage), 'data', accountId, region);
}

// One tenant's slice of a pool account.

export function gatewayName(stage: StageName, tenantId: TenantId, environment: Environment): string {
  return hyphenated(resourcePrefix(stage), tenantId, environment);
}

export function policyEngineName(stage: StageName, tenantId: TenantId, environment: Environment): string {
  return underscored('bosun', stage, tenantId, environment);
}

/** The generic agent host on AgentCore Runtime for one tenant environment. */
export function agentRuntimeName(stage: StageName, tenantId: TenantId, environment: Environment): string {
  return underscored('bosun', stage, tenantId, environment, 'host');
}

/** The tenant's context graph (an Agent Context) of one environment. */
export function agentContextName(stage: StageName, tenantId: TenantId, environment: Environment): string {
  return hyphenated(resourcePrefix(stage), tenantId, environment);
}

/** One state machine per workflow and environment. At most 77 characters; the limit is 80. */
export function stateMachineName(
  stage: StageName,
  tenantId: TenantId,
  environment: Environment,
  workflow: WorkflowName,
): string {
  return hyphenated(resourcePrefix(stage), tenantId, environment, workflow);
}

/** The IAM role of a persona. Context queries are signed with it. At most 64 characters, the IAM limit. */
export function personaRoleName(stage: StageName, tenantId: TenantId, persona: Persona): string {
  return hyphenated(resourcePrefix(stage), tenantId, 'persona', persona);
}

// Application inference profile names: letters and digits, each followed by at most one " ", "_" or "-", at
// most 64 characters (the CloudFormation resource schema of AWS::Bedrock::ApplicationInferenceProfile, prior
// knowledge, 2026-12-13, UNVERIFIED on an AWS page; `infra` tests the synthesised names against it).
const MODEL_PROFILE_NAME_MAX = 64;

/** FNV-1a, 32 bits, as 8 hex digits: a short stable tag for a name that would not fit otherwise. Not security. */
function shortTag(text: string): string {
  let hash = 0x811c9dc5;
  for (const char of text) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * The application inference profile of one model in one tenant environment (§5.3), so that Bedrock's own usage
 * is attributed to the tenant. The model id's punctuation becomes "-" (`us.vendor.model-1-0` →
 * `…-us-vendor-model-1-0`); when the whole would pass 64 characters, the model part is shortened
 * and a tag of the full model id keeps the name unique.
 */
export function modelProfileName(
  stage: StageName,
  tenantId: TenantId,
  environment: Environment,
  modelId: string,
): string {
  const model = modelId.replace(/[^0-9A-Za-z]+/g, '-').replace(/^-+|-+$/g, '');
  const head = hyphenated(resourcePrefix(stage), tenantId, environment);
  const full = model === '' ? hyphenated(head, shortTag(modelId)) : hyphenated(head, model);
  if (full.length <= MODEL_PROFILE_NAME_MAX) return full;
  const tag = shortTag(modelId);
  const room = MODEL_PROFILE_NAME_MAX - head.length - tag.length - 2;
  const shortened = model.slice(0, Math.max(0, room)).replace(/-+$/, '');
  return shortened === '' ? hyphenated(head, tag) : hyphenated(head, shortened, tag);
}

/** The tenant's user pool that issues the lane tokens. */
export function laneUserPoolName(stage: StageName, tenantId: TenantId): string {
  return hyphenated(resourcePrefix(stage), tenantId, 'lanes');
}

/** The OAuth client of one lane of one environment. */
export function laneClientName(
  stage: StageName,
  tenantId: TenantId,
  environment: Environment,
  lane: Lane,
): string {
  return hyphenated(resourcePrefix(stage), tenantId, environment, lane);
}

/** Secrets Manager name of a lane client's id and secret. Readable only with that tenant's session. */
export function laneClientSecretName(
  stage: StageName,
  tenantId: TenantId,
  environment: Environment,
  lane: Lane,
): string {
  return `bosun/${stage}/${tenantId}/${environment}/lane/${lane}`;
}

/**
 * The signing secret of one webhook endpoint. The control plane creates it in the cell account when the endpoint is
 * created and reads it to verify a delivery; the registry keeps only this name (D-028).
 */
export function webhookSecretName(stage: StageName, tenantId: TenantId, hookId: string): string {
  return `bosun/${stage}/${tenantId}/webhooks/${hookId}`;
}

/**
 * Values the deployer writes for a tenant environment, as SSM parameters. Shared components (the executor
 * serves every tenant of a pool account) read them by name, because no environment variable can hold a
 * value per tenant.
 */
export const TENANT_PARAMETERS = [
  /** MCP endpoint of the gateway. */
  'gateway-url',
  'gateway-arn',
  'policy-engine-arn',
  /** Token endpoint of the lane user pool. */
  'lane-token-endpoint',
  'agent-runtime-arn',
  'agent-context-arn',
  /** JSON: model id → the tenant environment's application inference profile for it (`ModelProfilesJsonSchema`). */
  'model-profiles',
] as const;
export type TenantParameter = (typeof TENANT_PARAMETERS)[number];

export function tenantParameterName(
  stage: StageName,
  tenantId: TenantId,
  environment: Environment,
  parameter: TenantParameter,
): string {
  return `/bosun/${stage}/tenants/${tenantId}/${environment}/${parameter}`;
}

/**
 * An application inference profile. AWS gives each one a generated id; the shape of that id is UNVERIFIED
 * (2026-12-13), so only the service, account and resource type are held to.
 */
export const ApplicationInferenceProfileArnSchema = z
  .string()
  .regex(
    /^arn:aws[a-z-]*:bedrock:[a-z0-9-]+:\d{12}:application-inference-profile\/[A-Za-z0-9]+$/,
    'expected the ARN of an application inference profile',
  );

/**
 * Model id → the tenant environment's application inference profile for that model. Model calls go to the
 * profile, so that Bedrock records the usage against the tenant; prices, usage records and traces stay keyed
 * by the model id. A model without an entry is not called (a deployment fault, `internal`).
 */
export const ModelProfileMapSchema = z
  .record(z.string().min(1).max(256), ApplicationInferenceProfileArnSchema)
  .refine((map) => Object.keys(map).length > 0, 'expected at least one model');
export type ModelProfileMap = z.infer<typeof ModelProfileMapSchema>;

/** The map as JSON text: the `model-profiles` parameter and the agent host's `MODEL_PROFILES`. */
export const ModelProfilesJsonSchema = z
  .string()
  .transform((text, ctx) => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'expected JSON' });
      return z.NEVER;
    }
  })
  .pipe(ModelProfileMapSchema);

/** The profile to call for `modelId`, or undefined. Own keys only: `constructor` is not a model. */
export function modelProfileArn(map: ModelProfileMap, modelId: string): string | undefined {
  return Object.hasOwn(map, modelId) ? map[modelId] : undefined;
}

// Object keys in the data bucket. Every key starts with the tenant id, which IAM compares with the session tag.

/** Prefix of everything one tenant environment stores. */
export function tenantObjectPrefix(tenantId: TenantId, environment: Environment): string {
  return `${tenantId}/${environment}/`;
}

/** Release bundles are stored once per tenant and read by both environments. */
export function bundleObjectKey(tenantId: TenantId, bundleHash: Sha256Hex): string {
  return `${tenantId}/bundles/${bundleHash}.json`;
}

/** Trigger payloads, step payloads and tool results of a run. */
export function payloadObjectPrefix(tenantId: TenantId, environment: Environment, runId: RunId): string {
  return `${tenantObjectPrefix(tenantId, environment)}payloads/${runId}/`;
}

/**
 * Where the approval service leaves the token of an approving decision on a denied call. The executor reads it
 * by approval id after `SendTaskSuccess` (`ApprovalTaskOutputSchema` carries no token), and sends it in the
 * `approved` lane; the interceptor burns its nonce on first use.
 */
export function approvalTokenObjectKey(
  tenantId: TenantId,
  environment: Environment,
  runId: RunId,
  approvalId: string,
): string {
  return `${payloadObjectPrefix(tenantId, environment, runId)}approvals/${approvalId}.token`;
}

/** The trigger payload of a run, written by admission before the execution starts. */
export function triggerObjectKey(tenantId: TenantId, environment: Environment, runId: RunId): string {
  return `${payloadObjectPrefix(tenantId, environment, runId)}trigger.json`;
}

/** Documents of a tenant environment's document source, as the context graph's knowledge base reads them. */
export function contextDocumentPrefix(tenantId: TenantId, environment: Environment): string {
  return `${tenantObjectPrefix(tenantId, environment)}context/documents/`;
}

/** The audit records of a run. */
export function auditObjectPrefix(tenantId: TenantId, environment: Environment, runId: RunId): string {
  return `${tenantObjectPrefix(tenantId, environment)}audit/${runId}/`;
}

/** One audit record. The index is zero-padded so that keys list in chain order. */
export function auditObjectKey(
  tenantId: TenantId,
  environment: Environment,
  runId: RunId,
  index: number,
): string {
  return `${auditObjectPrefix(tenantId, environment, runId)}${String(index).padStart(8, '0')}.json`;
}

// --- Environment variables --------------------------------------------------------------------------
//
// For each component: the variable names as constants and a schema to parse `process.env` with at start-up.
// `infra/` types the environment it sets as `z.input` of the same schema, so a missing variable is a
// compile error there and a start-up error here, never a surprise at run time.

const LogLevelSchema = z.enum(['debug', 'info', 'warn', 'error']).default('info');
const ArnSchema = z
  .string()
  .regex(/^arn:aws[a-z-]*:[a-z0-9-]+:[a-z0-9-]*:(?:\d{12})?:.+$/, 'expected an ARN');
/** A public key as base64 of its DER-encoded SubjectPublicKeyInfo, which is what KMS `GetPublicKey` returns. */
const PublicKeySchema = z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/, 'expected base64');

const commonEnv = {
  BOSUN_STAGE: StageNameSchema,
  /** Set by Lambda and by the task definition. */
  AWS_REGION: AwsRegionSchema,
  LOG_LEVEL: LogLevelSchema,
};

/** The control plane: API and background roles of one image. */
export const ControlPlaneEnvSchema = z.object({
  ...commonEnv,
  PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
  /** Secrets Manager secret with the registry's host, port, user and password. */
  DB_SECRET_ARN: ArnSchema,
  DB_NAME: z.string().min(1),
  /**
   * The user pool's issuer, and the web app's client id: the API accepts Cognito access tokens whose `client_id`
   * is this value (access tokens carry no `aud`).
   */
  OIDC_ISSUER: z.url(),
  OIDC_AUDIENCE: z.string().min(1),
  /** The pool account whose `deployer`, `starter` and `reader` roles the control plane assumes. */
  POOL_ACCOUNT_ID: AwsAccountIdSchema,
  /** KMS key that signs approval tokens. */
  APPROVAL_KEY_ARN: ArnSchema,
  /** KMS key that signs bundle manifests. */
  MANIFEST_KEY_ARN: ArnSchema,
  /** Queue the run projector reads run events from. */
  RUN_EVENT_QUEUE_URL: z.url(),
  /** Queue the approval service reads new requests from. */
  APPROVAL_REQUEST_QUEUE_URL: z.url(),
  /** The models of the stage. The compiler writes them into bundles; the drafter calls the `agent` one. */
  MODEL_EXTRACT_ID: z.string().min(1),
  MODEL_EXTRACT_FALLBACK_ID: z.string().min(1),
  MODEL_AGENT_ID: z.string().min(1),
  MODEL_AGENT_FALLBACK_ID: z.string().min(1),
});
export type ControlPlaneEnv = z.infer<typeof ControlPlaneEnvSchema>;

/**
 * The step executor: one function per pool account and environment, serving every tenant of the account.
 * It takes the tenant from the tag of the state machine that invoked it, then assumes the tenant-scoped
 * session. Model ids come from the bundle, not from the environment.
 */
export const ExecutorEnvSchema = z.object({
  ...commonEnv,
  BOSUN_ENVIRONMENT: EnvironmentSchema,
  LEDGER_TABLE: z.string().min(1),
  STEP_TABLE: z.string().min(1),
  DATA_BUCKET: z.string().min(1),
  /** Assumed with tenant session tags before any access to tenant data. */
  TENANT_SESSION_ROLE_ARN: ArnSchema,
  /** The cell's KMS key the executor signs run contexts with. */
  RUN_CONTEXT_KEY_ARN: ArnSchema,
  /** The `iss` claim to put in run contexts. */
  RUN_CONTEXT_ISSUER: z.string().min(1),
  /** The bus run events are put on. */
  RUN_EVENT_BUS_ARN: ArnSchema,
  /** The cell queue on which an approval request is opened. */
  APPROVAL_REQUEST_QUEUE_URL: z.url(),
  /**
   * The price table of every model the stage may call, as JSON (`PriceTableSchema` of `@bosun/core`). Required:
   * a model call whose cost cannot be checked against the run's budget is refused (fail closed).
   */
  BOSUN_MODEL_PRICES: z.string().min(2),
  /** The pool's Bedrock Guardrail, applied to the executor's own model call (the extraction step). */
  GUARDRAIL_ID: z.string().min(1),
  GUARDRAIL_VERSION: z.string().regex(/^(?:DRAFT|[1-9][0-9]*)$/, 'expected DRAFT or a version number'),
});
export type ExecutorEnv = z.infer<typeof ExecutorEnvSchema>;

/**
 * The gateway interceptors: one function per tenant environment, from one code asset. The deployer sets the
 * tenant and environment, and the interceptor refuses any run context issued for another one, so the tenant
 * never depends on what a request says.
 */
export const InterceptorEnvSchema = z.object({
  ...commonEnv,
  BOSUN_TENANT_ID: TenantIdSchema,
  BOSUN_ENVIRONMENT: EnvironmentSchema,
  LEDGER_TABLE: z.string().min(1),
  DATA_BUCKET: z.string().min(1),
  TENANT_SESSION_ROLE_ARN: ArnSchema,
  /** The only issuer whose run contexts and approval tokens are accepted. */
  TOKEN_ISSUER: z.string().min(1),
  /** Public key that verifies run contexts. */
  RUN_CONTEXT_PUBLIC_KEY: PublicKeySchema,
  /** Public key that verifies approval tokens. */
  APPROVAL_PUBLIC_KEY: PublicKeySchema,
});
export type InterceptorEnv = z.infer<typeof InterceptorEnvSchema>;

/** The agent host: one AgentCore Runtime per tenant environment, from one container image. */
export const AgentHostEnvSchema = z.object({
  ...commonEnv,
  BOSUN_TENANT_ID: TenantIdSchema,
  BOSUN_ENVIRONMENT: EnvironmentSchema,
  /** AgentCore Runtime requires 8080. */
  PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
  /** MCP endpoint of the tenant environment's gateway: the host's only action surface. */
  GATEWAY_URL: z.url(),
  /** Where the host gets its `agent` lane token, and the secret that holds the client's id and secret. */
  LANE_TOKEN_ENDPOINT: z.url(),
  LANE_CLIENT_SECRET_NAME: z.string().min(1),
  /** Agent configurations are read from the release bundle in this bucket. */
  DATA_BUCKET: z.string().min(1),
  TOKEN_ISSUER: z.string().min(1),
  /** The host verifies the run context it is handed before it loads anything. */
  RUN_CONTEXT_PUBLIC_KEY: PublicKeySchema,
  /** The tenant environment's context graph. Absent until the first graph build. */
  AGENT_CONTEXT_ARN: ArnSchema.optional(),
  /**
   * JSON of the tenant environment's application inference profiles by model id (`ModelProfilesJsonSchema`,
   * which the host parses at start-up). Every model call goes to the profile of its model.
   */
  MODEL_PROFILES: z.string().min(2),
  /**
   * The pool's Bedrock Guardrail, applied to every model call of the host. Set together; the host refuses to start
   * with only one of them.
   */
  GUARDRAIL_ID: z.string().min(1).optional(),
  GUARDRAIL_VERSION: z
    .string()
    .regex(/^(?:DRAFT|[1-9][0-9]*)$/, 'expected DRAFT or a version number')
    .optional(),
  /**
   * The AWS Context MCP endpoint, with `{region}` and `{agentContextId}` placeholders. UNVERIFIED: the endpoint
   * format of an agent context is not documented where this was built, so it is configuration and not derived;
   * without it the host answers from the compiled context pack (§6.7, degraded mode).
   */
  AGENT_CONTEXT_MCP_URL: z
    .string()
    .regex(/^https:\/\/\S+$/, 'expected an https URL template')
    .optional(),
});
export type AgentHostEnv = z.infer<typeof AgentHostEnvSchema>;

/** The sandbox TMS: a Lambda function on Aurora through the RDS Data API. */
export const SandboxTmsEnvSchema = z.object({
  TMS_DB_CLUSTER_ARN: ArnSchema,
  TMS_DB_SECRET_ARN: ArnSchema,
  TMS_DB_NAME: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/, 'expected a PostgreSQL database name'),
  LOG_LEVEL: LogLevelSchema,
});
export type SandboxTmsEnv = z.infer<typeof SandboxTmsEnvSchema>;

/** The schema of each component's environment, by component. */
export const COMPONENT_ENV_SCHEMAS = {
  'control-plane': ControlPlaneEnvSchema,
  executor: ExecutorEnvSchema,
  interceptor: InterceptorEnvSchema,
  'agent-host': AgentHostEnvSchema,
  'sandbox-tms': SandboxTmsEnvSchema,
} as const satisfies Record<Component, z.ZodObject>;

/**
 * The variable names of each component as constants: `EXECUTOR_ENV.LEDGER_TABLE === 'LEDGER_TABLE'`.
 * `infra/` uses them as keys when it sets a component's environment.
 */
export const CONTROL_PLANE_ENV = ControlPlaneEnvSchema.keyof().enum;
export const EXECUTOR_ENV = ExecutorEnvSchema.keyof().enum;
export const INTERCEPTOR_ENV = InterceptorEnvSchema.keyof().enum;
export const AGENT_HOST_ENV = AgentHostEnvSchema.keyof().enum;
export const SANDBOX_TMS_ENV = SandboxTmsEnvSchema.keyof().enum;
