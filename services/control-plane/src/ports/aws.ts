import type {
  AslDefinition,
  ContextCitation,
  DeploymentRecord,
  EnforcementMode,
  Environment,
  EvaluationResult,
  JsonObject,
  JsonValue,
  McpToolName,
  Persona,
  PolicyLanguage,
  ReleaseBundle,
  RunExecutionInput,
  RunId,
  Sha256Hex,
  TenantId,
  ToolTarget,
  WorkflowName,
} from '@bosun/contracts';

/**
 * The ports through which the control plane reaches AWS. Each adapter in `adapters/aws` assumes one of the pool
 * account's roles (`deployer`, `starter`, `reader`) with the tenant as a session tag where the role requires it;
 * the control plane holds no standing access to tenant data. Tests use in-memory fakes under `test/`.
 */

export interface TenantScope {
  readonly tenantId: TenantId;
  readonly environment: Environment;
}

// --- Gateway and connections (deployer role) ---------------------------------------------------------------

export interface RegisterTargetRequest extends TenantScope {
  readonly connector: string;
  readonly target: ToolTarget;
  /** `oauth_consent` targets need a credential provider and a consent URL for the user. */
  readonly auth: 'oauth_consent' | 'oauth_client_credentials' | 'aws_iam';
  readonly signal?: AbortSignal;
}

export interface RegisteredTarget {
  readonly targetId: string;
  /** The AgentCore Identity credential provider. A reference only; the credential goes to the vault. */
  readonly credentialProviderArn?: string;
  /** Where to send the user for OAuth consent. */
  readonly consentUrl?: string;
  /** True when the vault already holds a credential for the target. */
  readonly hasCredential: boolean;
}

export interface GatewayAdmin {
  /** Finds or creates the gateway target of a connection. Idempotent by target name. */
  registerTarget(request: RegisterTargetRequest): Promise<RegisteredTarget>;
  /** Calls one read tool through the tenant environment's gateway, on the step lane. */
  callReadTool(
    request: TenantScope & { tool: McpToolName; input: JsonObject; signal?: AbortSignal },
  ): Promise<JsonValue>;
}

// --- Policy engine (deployer role) ---------------------------------------------------------------------------

export interface PolicyAdmin {
  /**
   * Creates or updates a policy in the tenant environment's engine. `name` is stable (the pack id or the
   * pipeline id), so a repeat is an update. Returns the engine's id of the policy.
   */
  putPolicy(
    request: TenantScope & {
      name: string;
      description: string;
      language: PolicyLanguage;
      /** The rendered text: `{{gatewayArn}}` already replaced by the adapter's caller or the adapter. */
      text: string;
      mode: EnforcementMode;
      signal?: AbortSignal;
    },
  ): Promise<{ enginePolicyId: string }>;
  /** Removes a policy from the engine. A policy that is not there is not an error. */
  deletePolicy(request: TenantScope & { enginePolicyId: string; signal?: AbortSignal }): Promise<void>;
  /** The gateway-wide mode: in `LOG_ONLY` every call succeeds whatever the policies say. */
  setEnforcementMode(request: TenantScope & { mode: EnforcementMode; signal?: AbortSignal }): Promise<void>;
  /**
   * The mode the gateway has now, read from the gateway itself (D-026): a stack deploy can reset it to `ENFORCE`
   * behind the registry's back. A gateway without a policy engine is an error, not a mode.
   */
  getEnforcementMode(request: TenantScope & { signal?: AbortSignal }): Promise<EnforcementMode>;
  /** The gateway ARN the policies of a tenant environment are rendered for. */
  gatewayArn(request: TenantScope & { signal?: AbortSignal }): Promise<string>;
}

// --- State machines and executions -----------------------------------------------------------------------

export interface StateMachineAdmin {
  /**
   * Creates or updates the workflow's state machine in the pool account (deployer role), tagged with project,
   * stage, tenant and environment, and publishes a version. Returns the version ARN runs start on. An existing
   * machine whose tenant or environment tag differs from the request is refused with `isolation_violation`
   * and left unchanged: the executor takes a run's tenant from those tags.
   */
  deploy(
    request: TenantScope & {
      workflow: WorkflowName;
      definition: AslDefinition;
      bundleHash: Sha256Hex;
      description: string;
      signal?: AbortSignal;
    },
  ): Promise<{ stateMachineArn: string; versionArn: string }>;
  /** The ARN of the executor alias the definition must invoke, for placeholder substitution. */
  executorAliasArn(environment: Environment): string;
}

export interface ExecutionStarter {
  /** `StartExecution` named after the run id (starter role), so a repeat cannot start a second execution. */
  start(
    request: TenantScope & {
      stateMachineVersionArn: string;
      runId: RunId;
      input: RunExecutionInput;
      signal?: AbortSignal;
    },
  ): Promise<{ executionArn: string }>;
  stop(
    request: TenantScope & { runId: RunId; workflow: WorkflowName; cause: string; signal?: AbortSignal },
  ): Promise<void>;
  /** Answers an approval task token: success with an output, or failure with a step error name. */
  sendTaskResult(
    request: TenantScope & {
      taskToken: string;
      result: { success: JsonObject } | { failure: { error: string; cause: string } };
      signal?: AbortSignal;
    },
  ): Promise<void>;
}

// --- Objects in the pool account's data bucket ---------------------------------------------------------

export interface StoredObject {
  readonly body: Uint8Array;
  readonly contentType: string;
  /** Object Lock retention, when the object has one. */
  readonly retainUntil?: string;
}

export interface TenantObjects {
  /** Content-addressed bundle (deployer role). Writing the same bundle twice changes nothing. */
  putBundle(request: { tenantId: TenantId; bundle: ReleaseBundle; signal?: AbortSignal }): Promise<string>;
  /**
   * The deployment record of a tenant environment (deployer role), at `deploymentRecordObjectKey`, replacing the
   * previous one. Returns the object key.
   */
  putDeploymentRecord(request: { record: DeploymentRecord; signal?: AbortSignal }): Promise<string>;
  /** A payload of a run (starter role, under the run's payload prefix). */
  putPayload(
    request: TenantScope & { key: string; body: Uint8Array; contentType: string; signal?: AbortSignal },
  ): Promise<void>;
  /** Reads one object of the tenant (reader role, tenant session). The key must start with the tenant id. */
  getObject(request: {
    tenantId: TenantId;
    key: string;
    signal?: AbortSignal;
  }): Promise<StoredObject | undefined>;
  /** Lists keys under a prefix of the tenant, in key order (reader role). */
  listKeys(request: { tenantId: TenantId; prefix: string; signal?: AbortSignal }): Promise<string[]>;
  /** Lists objects under a prefix of the tenant with the time each was written, in key order (reader role). */
  listObjects(request: { tenantId: TenantId; prefix: string; signal?: AbortSignal }): Promise<ListedObject[]>;
}

/** An object of a listing: its key and when it was written (ISO 8601). */
export interface ListedObject {
  readonly key: string;
  readonly lastModified: string;
}

// --- Webhook signing secrets (cell account, the service's own role) -----------------------------------

/**
 * The HMAC key of each webhook endpoint, one Secrets Manager secret per hook at `webhookSecretName` (D-028). The
 * registry keeps only the name. The secret lives in the cell account, so the service's task role reaches it
 * directly: no tenant session is involved, and the name, built from the tenant and the hook id, is the scope.
 */
export interface WebhookSecrets {
  /** Creates the hook's secret, tagged with the project, the stage and the tenant. Returns its name. */
  create(request: {
    tenantId: TenantId;
    hookId: string;
    secret: string;
    signal?: AbortSignal;
  }): Promise<string>;
  /** The hook's secret, or undefined when there is none (never created, or deleted). */
  read(request: { tenantId: TenantId; hookId: string; signal?: AbortSignal }): Promise<string | undefined>;
}

// --- Context graph (persona roles and deployer) ------------------------------------------------------

export interface ContextQueryResult {
  readonly answer: string;
  readonly citations: readonly ContextCitation[];
  /** Columns the data layer withheld from the persona. */
  readonly withheld: readonly string[];
  /** Freshness of the sources behind the answer. */
  readonly asOf: string;
}

export interface ContextGraph {
  /** Asks the tenant environment's Agent Context, signed with the persona's role. */
  query(
    request: TenantScope & { persona: Persona; question: string; signal?: AbortSignal },
  ): Promise<ContextQueryResult>;
  /** Uploads an ontology version (Turtle) to the environment's Agent Context, creating the context if needed. */
  publishOntology(
    request: TenantScope & { name: string; version: number; turtle: string; signal?: AbortSignal },
  ): Promise<{ agentContextArn: string }>;
}

// --- Evaluation ---------------------------------------------------------------------------------

export interface EvaluationRunner {
  /**
   * Runs a version's evaluation suite in the test environment. The harness is its own package; the control plane
   * records what it reports.
   */
  run(request: {
    tenantId: TenantId;
    workflow: WorkflowName;
    version: number;
    bundleHash: Sha256Hex;
    suite: string;
    signal?: AbortSignal;
  }): Promise<Omit<EvaluationResult, 'evalRunId' | 'tenantId' | 'workflow' | 'startedAt'>>;
}

// --- Queues ---------------------------------------------------------------------------------

export interface QueueMessage {
  readonly id: string;
  readonly body: string;
  readonly receiptHandle: string;
  /** How often the message has been received, for poison-message logs. */
  readonly receiveCount: number;
}

export interface QueueConsumer {
  /** Long-polls for up to ten messages. Resolves with none when the signal aborts. */
  receive(signal: AbortSignal): Promise<QueueMessage[]>;
  /** Deletes handled messages. A message not deleted becomes visible again and is redelivered, then dead-lettered. */
  delete(receiptHandles: readonly string[]): Promise<void>;
}
