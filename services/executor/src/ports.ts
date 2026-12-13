import type {
  ApprovalRequestMessage,
  AuditRecord,
  DeploymentRecord,
  Environment,
  JsonObject,
  JsonValue,
  Lane,
  OperatorRequestMessage,
  ReleaseBundle,
  RunEvent,
  RunId,
  StageName,
  TenantId,
  TenantParameter,
} from '@bosun/contracts';
import type { Clock, LedgerStore, PriceTable, Signer, Sleep } from '@bosun/core';
import type { Logger } from './logger.ts';

/**
 * The interfaces the executor's logic runs against. The AWS adapters in `adapters/` implement them; tests
 * give in-memory versions from `test/`. Every method takes an `AbortSignal`, and every adapter adds its own
 * time-out on top.
 */

/** The tenant and environment of the state machine that invoked a task, as the deployer tagged it. */
export interface StateMachineIdentity {
  readonly tenantId: TenantId;
  readonly environment: Environment;
  /** The state machine's name, which must be `stateMachineName(stage, tenant, environment, workflow)`. */
  readonly name: string;
  /** The ARN without a version or alias qualifier. */
  readonly arn: string;
}

export interface StateMachineTags {
  /** The tags of a state machine, by unqualified ARN. */
  tagsOf(arn: string, signal: AbortSignal): Promise<Readonly<Record<string, string>>>;
}

/** A step's record in the run state: written once, by the first attempt that completes the step. */
export interface StepRecord {
  readonly statePath: string;
  readonly stepId: string;
  readonly itemIndex?: number | undefined;
  readonly itemKey?: string | undefined;
  readonly port: string;
  /** The output inline, when small. */
  readonly output?: JsonValue | undefined;
  /** Object key of the output, when large. */
  readonly outputRef?: string | undefined;
  readonly outputHash: string;
  /** Order of completion within the run, for compensation newest first. */
  readonly completedSeq: number;
  /** The write the step made, for compensation. */
  readonly write?:
    | { readonly tool: string; readonly idempotencyKey: string; readonly actionHash: string }
    | undefined;
}

export interface BudgetState {
  readonly spentMicroUsd: number;
  readonly reservedMicroUsd: number;
}

/** The tenant's step store (DynamoDB, partition `<tenant>#<environment>#<run>`). */
export interface StepStore {
  getStep(runId: RunId, statePath: string): Promise<StepRecord | undefined>;
  /** First writer wins: answers the record that is stored after the call, which may be an earlier one. */
  putStepIfAbsent(runId: RunId, record: StepRecord): Promise<StepRecord>;
  listSteps(runId: RunId): Promise<readonly StepRecord[]>;
  /** The items a `foreach` task resolved, inline or by object key. */
  putItemsIfAbsent(runId: RunId, stepId: string, items: readonly JsonValue[]): Promise<readonly JsonValue[]>;
  getItems(runId: RunId, stepId: string): Promise<readonly JsonValue[] | undefined>;
  /** The next number of the run's atomic event counter. */
  nextSequence(runId: RunId): Promise<number>;
  /** The policy-session generation of the run; 0 until a policy change bumps it. */
  generation(runId: RunId): Promise<number>;
  /**
   * Moves the generation from `from` to `from + 1` in one conditional write, unless it is no longer `from`;
   * answers the generation stored afterwards. Callers that all saw `from` move it once between them, and a
   * caller with a stale `from` never moves it past a generation nobody has used.
   */
  advanceGeneration(runId: RunId, from: number): Promise<number>;
  budget(runId: RunId): Promise<BudgetState>;
  /** Reserves `microUsd` unless spent plus reserved would pass `limitMicroUsd`. */
  reserveBudget(runId: RunId, microUsd: number, limitMicroUsd: number): Promise<boolean>;
  /** Releases a reservation and adds what the call actually cost. */
  settleBudget(runId: RunId, reservedMicroUsd: number, spentMicroUsd: number): Promise<void>;
  /** A once-only marker: true for the first caller. */
  markOnce(runId: RunId, marker: string): Promise<boolean>;
  hasMarker(runId: RunId, marker: string): Promise<boolean>;
  auditHead(runId: RunId): Promise<AuditRecord | undefined>;
  /** Moves the head from `previousIndex` to `record`; false if another writer moved it first. */
  advanceAuditHead(runId: RunId, record: AuditRecord, previousIndex: number | undefined): Promise<boolean>;
}

/** The tenant's objects in the data bucket. Keys are always under the tenant's prefixes. */
export interface ObjectStore {
  getText(key: string): Promise<string | undefined>;
  /** Create-only: false when the key already holds an object. */
  putIfAbsent(key: string, body: string): Promise<boolean>;
}

export interface Secrets {
  getSecret(name: string): Promise<string>;
}

export interface TenantParameters {
  get(name: TenantParameter): Promise<string>;
}

/** What the executor may do with one tenant's data, under that tenant's session. */
export interface TenantScope {
  readonly tenantId: TenantId;
  readonly environment: Environment;
  readonly steps: StepStore;
  readonly objects: ObjectStore;
  readonly ledger: LedgerStore;
  readonly secrets: Secrets;
  readonly parameters: TenantParameters;
}

export interface TenantScopes {
  scopeFor(tenantId: TenantId, signal: AbortSignal): TenantScope;
}

export interface EventSink {
  /** Puts run events on the bus. `resources` names the state machine, whose tag the projector trusts. */
  put(events: readonly RunEvent[], resources: readonly string[], signal: AbortSignal): Promise<void>;
}

export interface WorkQueue {
  sendApproval(message: ApprovalRequestMessage, signal: AbortSignal): Promise<void>;
  sendOperator(message: OperatorRequestMessage, signal: AbortSignal): Promise<void>;
}

export interface LaneTokens {
  /** A bearer token of the tenant environment's lane client, cached until shortly before it expires. */
  tokenFor(scope: TenantScope, lane: Lane, signal: AbortSignal): Promise<string>;
}

/** A tool call through the tenant environment's gateway. */
export interface GatewayRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly name: string;
  readonly arguments: JsonObject;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export type GatewayAnswer =
  /** An MCP result came back (which may be an error result). */
  | { readonly kind: 'result'; readonly result: JsonObject }
  /** No result: a transport failure, an HTTP error status or a time-out. */
  | { readonly kind: 'transport'; readonly status?: number; readonly timedOut: boolean };

export interface Gateway {
  callTool(request: GatewayRequest): Promise<GatewayAnswer>;
}

/** One structured model call (§6.3, agent step without tools). */
/** One turn of the conversation with the model. Only text: the executor's model calls have no tools. */
export interface ModelTurn {
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

/**
 * One model call, built with core's prompt builders (`libs/core/src/prompt.ts`) exactly as the agent host and
 * the evaluation harness build theirs, so what is evaluated is what runs.
 */
export interface ModelRequest {
  /** What the call is priced, recorded and traced as. */
  readonly modelId: string;
  /**
   * The tenant environment's application inference profile for `modelId`: what Bedrock is called with, so
   * that Bedrock attributes the usage to the tenant (§5.3).
   */
  readonly profileArn: string;
  /** Built from the bundle only (`buildSystemPrompt`): nothing a sender supplied is ever in here. */
  readonly system: string;
  /** The untrusted step input in its delimited block first; then, on the re-ask, the reply and the repair. */
  readonly messages: readonly ModelTurn[];
  readonly maxTokens: number;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export interface ModelResponse {
  /** The model's reply text, which should be one JSON object. */
  readonly text: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly latencyMs: number;
}

export type ModelFailure = 'throttled' | 'unavailable' | 'timeout' | 'invalid_request';

/** A model call that failed, classified for retry and fallback. */
export class ModelCallError extends Error {
  override readonly name = 'ModelCallError';
  constructor(
    readonly failure: ModelFailure,
    message: string,
  ) {
    super(message);
  }
}

export interface Model {
  converse(request: ModelRequest): Promise<ModelResponse>;
}

export interface AgentRuntimeRequest {
  readonly runtimeArn: string;
  readonly sessionId: string;
  readonly payload: string;
  readonly traceparent?: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export interface AgentRuntime {
  invoke(request: AgentRuntimeRequest): Promise<{ readonly statusCode: number; readonly body: string }>;
}

/** Everything a task needs; built once per execution environment. */
export interface ExecutorDeps {
  readonly stage: StageName;
  readonly environment: Environment;
  readonly issuer: string;
  readonly clock: Clock;
  readonly sleep: Sleep;
  readonly logger: Logger;
  readonly stateMachines: StateMachineTags;
  readonly tenants: TenantScopes;
  readonly runContextSigner: Signer;
  readonly events: EventSink;
  readonly queue: WorkQueue;
  readonly laneTokens: LaneTokens;
  readonly gateway: Gateway;
  readonly model: Model;
  readonly agentRuntime: AgentRuntime;
  /** Absent when the deployment provides no price table: every model call is then refused. */
  readonly prices?: PriceTable;
  readonly bundles: BundleCache;
}

export interface BundleCache {
  get(scope: TenantScope, bundleHash: string): Promise<ReleaseBundle>;
  /** The tenant environment's deployment record; `fresh` reads it past the cache and caches what it read. */
  deployment(scope: TenantScope, options?: { readonly fresh?: boolean }): Promise<DeploymentRecord>;
}
