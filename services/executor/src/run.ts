import {
  type AuditRecord,
  AuditRecordSchema,
  auditObjectKey,
  type CompiledStep,
  type ConnectionId,
  canonicalJson,
  type DeploymentRecord,
  type ExecutionPlan,
  type JsonObject,
  type JsonValue,
  JsonValueSchema,
  MICRO_USD_PER_CENT,
  PlatformError,
  parseVersionedRef,
  payloadObjectPrefix,
  type ReleaseBundle,
  type RunEvent,
  type StepTaskInput,
  stateMachineName,
  TAG_KEYS,
  TenantIdSchema,
  type ToolTarget,
  triggerObjectKey,
  WorkflowNameSchema,
} from '@bosun/contracts';
import {
  appendRecord,
  checkBudget,
  createRunEventBuilder,
  type ExpressionScope,
  type RunEventBody,
  sha256Hex,
  worstCaseCallCost,
} from '@bosun/core';
import type { Logger } from './logger.ts';
import type { ExecutorDeps, StateMachineIdentity, StepRecord, TenantScope } from './ports.ts';

/**
 * What every task does before its own work, and the run-level services it uses: the tenant from the
 * invoking state machine, the tenant-scoped data, the bundle, the run state, events, budget and audit.
 */

// arn:aws:states:<region>:<account>:stateMachine:<name>[:<version or alias>]
const STATE_MACHINE_ARN =
  /^(arn:aws[a-z-]*:states:[a-z0-9-]+:\d{12}:stateMachine:([A-Za-z0-9_-]{1,80}))(?::[A-Za-z0-9_.$-]{1,80})?$/;

/** Outputs up to this size are kept in the step store; larger ones go to the bucket (§6.3). */
export const INLINE_OUTPUT_BYTES = 16 * 1024;

export interface TaskContext {
  readonly deps: ExecutorDeps;
  readonly task: StepTaskInput;
  readonly identity: StateMachineIdentity;
  readonly scope: TenantScope;
  readonly bundle: ReleaseBundle;
  readonly plan: ExecutionPlan;
  /**
   * The tenant environment's deployment record, from a cache of a minute. Replaced by a fresh read when a
   * lookup misses (`deployedBundle`, `deployedConnection`), so that what is signed later in the task agrees.
   */
  deployment: DeploymentRecord;
  readonly logger: Logger;
  readonly signal: AbortSignal;
  readonly traceId: string;
  /** Epoch milliseconds after which the run may not start another call. */
  readonly deadlineMs: number;
}

const tagCache = new Map<string, { tags: Readonly<Record<string, string>>; until: number }>();
const TAG_CACHE_MS = 5 * 60 * 1000;

/**
 * The tenant of a task, from the tags the deployer put on the state machine that invoked it. The ARN comes
 * from `$$.StateMachine.Id`, which Step Functions writes; nothing in the execution input can change it, and
 * the tags are read from Step Functions, not from the task.
 */
export async function resolveStateMachine(
  deps: ExecutorDeps,
  stateMachineArn: string | undefined,
  signal: AbortSignal,
): Promise<StateMachineIdentity> {
  if (stateMachineArn === undefined) {
    throw new PlatformError('forbidden', 'The task does not name the state machine that invoked it.');
  }
  const match = STATE_MACHINE_ARN.exec(stateMachineArn);
  const arn = match?.[1];
  const name = match?.[2];
  if (arn === undefined || name === undefined) {
    throw new PlatformError('forbidden', 'The task names no state machine ARN.');
  }
  const now = deps.clock.now().getTime();
  const cached = tagCache.get(arn);
  const tags =
    cached !== undefined && cached.until > now ? cached.tags : await deps.stateMachines.tagsOf(arn, signal);
  if (cached === undefined || cached.until <= now) tagCache.set(arn, { tags, until: now + TAG_CACHE_MS });
  const tenant = TenantIdSchema.safeParse(tags[TAG_KEYS.tenant]);
  if (!tenant.success) throw new PlatformError('forbidden', 'The invoking state machine has no tenant tag.');
  if (tags[TAG_KEYS.environment] !== deps.environment) {
    throw new PlatformError('forbidden', 'The invoking state machine belongs to another environment.');
  }
  return { tenantId: tenant.data, environment: deps.environment, name, arn };
}

/** Clears the per-environment caches. Tests use it; a running function relies on their time-outs. */
export function forgetCaches(): void {
  tagCache.clear();
  triggerCache.clear();
}

export async function openTask(
  deps: ExecutorDeps,
  task: StepTaskInput,
  signal: AbortSignal,
): Promise<TaskContext> {
  const identity = await resolveStateMachine(deps, task.stateMachineArn, signal);
  const scope = deps.tenants.scopeFor(identity.tenantId, signal);
  const bundle = await deps.bundles.get(scope, task.bundleHash);
  const plan = bundle.plan;
  if (plan === undefined) throw new PlatformError('validation', 'The bundle has no execution plan.');
  // The state machine must be this tenant's machine for the bundle's workflow, so a bundle of one workflow
  // cannot be run under another workflow's state machine.
  const workflow = WorkflowNameSchema.parse(parseVersionedRef(bundle.manifest.workflow).name);
  if (stateMachineName(deps.stage, identity.tenantId, identity.environment, workflow) !== identity.name) {
    throw new PlatformError('forbidden', 'The state machine does not belong to the bundle it runs.');
  }
  if (task.run.triggerRef !== triggerObjectKey(identity.tenantId, identity.environment, task.runId)) {
    throw new PlatformError('forbidden', 'The trigger is not the run’s own trigger object.');
  }
  const deployment = ownDeployment(identity, await deps.bundles.deployment(scope));
  const started = Date.parse(task.run.startedAt);
  const logger = deps.logger.child({
    tenantId: identity.tenantId,
    environment: identity.environment,
    runId: task.runId,
    traceId: task.run.traceId,
    ...('stepId' in task ? { stepId: task.stepId } : {}),
  });
  return {
    deps,
    task,
    identity,
    scope,
    bundle,
    plan,
    deployment,
    logger,
    signal,
    traceId: task.run.traceId,
    deadlineMs: started + plan.deadlineSeconds * 1000,
  };
}

function ownDeployment(identity: StateMachineIdentity, record: DeploymentRecord): DeploymentRecord {
  if (record.tenantId !== identity.tenantId || record.environment !== identity.environment) {
    throw new PlatformError(
      'isolation_violation',
      'The deployment record belongs to another tenant environment.',
    );
  }
  return record;
}

/**
 * Looks something up in the deployment record, and on a miss reads the record again, once, before answering
 * undefined: the cached record can be up to a minute older than a promotion or a newly connected target.
 */
async function lookUpDeployed<T>(
  ctx: TaskContext,
  what: string,
  pick: (record: DeploymentRecord) => T | undefined,
): Promise<T | undefined> {
  const cached = pick(ctx.deployment);
  if (cached !== undefined) return cached;
  ctx.deployment = ownDeployment(ctx.identity, await ctx.deps.bundles.deployment(ctx.scope, { fresh: true }));
  const fresh = pick(ctx.deployment);
  ctx.logger.info('deployment record read again after a miss', { what, found: fresh !== undefined });
  return fresh;
}

/** The deployment record's entry for a bundle, reading the record again once if the cached one lacks it. */
export function deployedBundle(
  ctx: TaskContext,
  bundleHash: string,
): Promise<DeploymentRecord['bundles'][string] | undefined> {
  return lookUpDeployed(ctx, 'bundle', (record) =>
    Object.hasOwn(record.bundles, bundleHash) ? record.bundles[bundleHash] : undefined,
  );
}

/** The connection deployed for a target, reading the record again once if the cached one lacks it. */
export function deployedConnection(ctx: TaskContext, target: ToolTarget): Promise<ConnectionId | undefined> {
  return lookUpDeployed(ctx, 'connection', (record) =>
    Object.hasOwn(record.connections, target) ? record.connections[target] : undefined,
  );
}

export function compiledStep(ctx: TaskContext, stepId: string): CompiledStep {
  const step = ctx.plan.steps.find((candidate) => candidate.id === stepId);
  if (step === undefined) throw new PlatformError('validation', `The plan has no step "${stepId}".`);
  return step;
}

// --- Events -----------------------------------------------------------------------------------------

/**
 * Builds and puts run events. `required` is for the events a run cannot end without (`finish`), and for the
 * end of a wait, whose task does nothing else (D-038): their loss fails the task so that it is retried. Other
 * events are the timeline of work whose effect is already durable, and failing that work again because the
 * timeline missed a line would be worse than the gap.
 */
export async function emit(
  ctx: TaskContext,
  bodies: readonly RunEventBody[],
  options: { required?: boolean } = {},
): Promise<readonly RunEvent[]> {
  const builder = createRunEventBuilder(
    {
      tenantId: ctx.identity.tenantId,
      environment: ctx.identity.environment,
      runId: ctx.task.runId,
      traceId: ctx.traceId,
    },
    ctx.deps.clock,
    { next: (runId) => ctx.scope.steps.nextSequence(runId) },
  );
  try {
    const events: RunEvent[] = [];
    for (const body of bodies) events.push(await builder.build(body));
    await ctx.deps.events.put(events, [ctx.identity.arn], ctx.signal);
    return events;
  } catch (error) {
    ctx.logger.error('run events not emitted', { types: bodies.map((body) => body.type) });
    // Retryable: the state machine runs the task again, and the events carry fresh sequence numbers.
    if (options.required === true) {
      throw error instanceof PlatformError
        ? error
        : new PlatformError('upstream_timeout', 'The run events were not delivered.');
    }
    return [];
  }
}

// --- Run state --------------------------------------------------------------------------------------

const triggerCache = new Map<string, JsonValue>();
const TRIGGER_CACHE_SIZE = 32;

async function readJson(ctx: TaskContext, key: string): Promise<JsonValue> {
  const text = await ctx.scope.objects.getText(key);
  if (text === undefined) throw new PlatformError('not_found', 'A payload of the run is missing.');
  return JsonValueSchema.parse(JSON.parse(text));
}

export async function triggerPayload(ctx: TaskContext): Promise<JsonValue> {
  const key = triggerObjectKey(ctx.identity.tenantId, ctx.identity.environment, ctx.task.runId);
  const cached = triggerCache.get(key);
  if (cached !== undefined) return cached;
  const value = await readJson(ctx, key);
  if (triggerCache.size >= TRIGGER_CACHE_SIZE) triggerCache.clear();
  triggerCache.set(key, value);
  return value;
}

export async function outputOf(ctx: TaskContext, record: StepRecord): Promise<JsonValue> {
  if (record.output !== undefined) return record.output;
  if (record.outputRef === undefined) return null;
  return readJson(ctx, record.outputRef);
}

/**
 * The run state an expression may read: the trigger and the output of every completed step. A `foreach`
 * step's output is the list of its elements' outputs, in order.
 */
export async function expressionScope(
  ctx: TaskContext,
  extra: { item?: JsonValue; result?: JsonValue } = {},
): Promise<ExpressionScope> {
  const records = await ctx.scope.steps.listSteps(ctx.task.runId);
  const steps: Record<string, JsonValue> = {};
  const items = new Map<string, JsonValue[]>();
  for (const record of records) {
    const output = await outputOf(ctx, record);
    if (record.itemIndex === undefined) {
      if (!items.has(record.stepId)) steps[record.stepId] = output;
      continue;
    }
    const list = items.get(record.stepId) ?? [];
    list[record.itemIndex] = output;
    items.set(record.stepId, list);
  }
  for (const [stepId, list] of items) steps[stepId] = Array.from(list, (value) => value ?? null);
  return {
    trigger: await triggerPayload(ctx),
    steps,
    ...(extra.item === undefined ? {} : { item: extra.item }),
    ...(extra.result === undefined ? {} : { result: extra.result }),
  };
}

/** The element of a `foreach` a task runs for, checked against the key the `foreach` task gave it. */
export async function currentItem(ctx: TaskContext): Promise<JsonValue | undefined> {
  if (!('item' in ctx.task) || ctx.task.item === undefined) return undefined;
  const { item } = ctx.task;
  const items = await ctx.scope.steps.getItems(ctx.task.runId, ctx.task.stepId);
  const value = items?.[item.index];
  if (value === undefined || itemKeyOf(item.index, value) !== item.key) {
    throw new PlatformError('validation', 'The element of the foreach is not the one its key names.');
  }
  return value;
}

/** The key of one element: its position and a hash of its value, so a re-resolved list gives the same keys. */
export function itemKeyOf(index: number, value: JsonValue): string {
  return `${index}-${sha256Hex(canonicalJson(value)).slice(0, 16)}`;
}

/**
 * Records a step's output, first writer wins: a retry of a task whose first attempt already completed the
 * step answers the recorded port and output, so a later step never sees two different outputs.
 */
export async function completeStep(
  ctx: TaskContext,
  result: { port: string; output: JsonValue; write?: StepRecord['write'] },
): Promise<StepRecord> {
  if (!('statePath' in ctx.task)) throw new PlatformError('internal', 'Only a step task completes a step.');
  const body = canonicalJson(result.output);
  const outputHash = sha256Hex(body);
  let outputRef: string | undefined;
  if (Buffer.byteLength(body) > INLINE_OUTPUT_BYTES) {
    outputRef = `${payloadObjectPrefix(ctx.identity.tenantId, ctx.identity.environment, ctx.task.runId)}steps/${outputHash}.json`;
    await ctx.scope.objects.putIfAbsent(outputRef, body);
  }
  const item = ctx.task.item;
  return ctx.scope.steps.putStepIfAbsent(ctx.task.runId, {
    statePath: ctx.task.statePath,
    stepId: ctx.task.stepId,
    ...(item === undefined ? {} : { itemIndex: item.index, itemKey: item.key }),
    port: result.port,
    ...(outputRef === undefined ? { output: result.output } : { outputRef }),
    outputHash,
    completedSeq: await ctx.scope.steps.nextSequence(ctx.task.runId),
    ...(result.write === undefined ? {} : { write: result.write }),
  });
}

// --- Deadline and budget ----------------------------------------------------------------------------

export function checkDeadline(ctx: TaskContext): void {
  if (ctx.deps.clock.now().getTime() >= ctx.deadlineMs) {
    throw new PlatformError('deadline_exceeded', 'The run passed its deadline.');
  }
}

export function remainingMs(ctx: TaskContext): number {
  return ctx.deadlineMs - ctx.deps.clock.now().getTime();
}

/**
 * Reserves the most a call can cost against the run's budget, after `checkBudget` says it fits. The
 * reservation itself is a conditional write, so concurrent calls of a `foreach` cannot pass the budget
 * together. Answers the reserved amount, to settle when the call reported its usage.
 */
export async function reserveBudget(ctx: TaskContext, nextMicroUsd: number): Promise<number> {
  checkDeadline(ctx);
  const state = await ctx.scope.steps.budget(ctx.task.runId);
  const check = checkBudget({
    budgetUsdCents: ctx.plan.maxCostUsdCents,
    spentMicroUsd: state.spentMicroUsd,
    reservedMicroUsd: state.reservedMicroUsd,
    nextMicroUsd,
  });
  if (!check.ok) throw new PlatformError('budget_exceeded', 'The run has spent its budget.');
  if (nextMicroUsd === 0) return 0;
  const limit = ctx.plan.maxCostUsdCents * MICRO_USD_PER_CENT;
  if (!(await ctx.scope.steps.reserveBudget(ctx.task.runId, nextMicroUsd, limit))) {
    throw new PlatformError('budget_exceeded', 'The run has spent its budget.');
  }
  return nextMicroUsd;
}

/** The reservation for one model call, priced from the configured table. No table, no call. */
export function worstCaseModelCost(ctx: TaskContext, modelId: string, maxTokens: number): number {
  const prices = ctx.deps.prices;
  if (prices === undefined) {
    throw new PlatformError('validation', 'No model price table is configured, so no budget can be checked.');
  }
  return worstCaseCallCost(prices, modelId, maxTokens);
}

// --- Audit ------------------------------------------------------------------------------------------

const AUDIT_ROUNDS = 5;

/**
 * Appends one record to the run's audit chain, once per `marker`: a retried task does not write it twice.
 * Each record is a create-only object at its index, so two writers cannot take the same index; the loser
 * moves the head to the winner's record and tries the next index.
 */
export async function appendAudit(
  ctx: TaskContext,
  marker: string,
  type: string,
  body: JsonObject,
): Promise<AuditRecord | undefined> {
  const { steps, objects } = ctx.scope;
  const runId = ctx.task.runId;
  if (await steps.hasMarker(runId, `audit#${marker}`)) return steps.auditHead(runId);
  for (let round = 0; round < AUDIT_ROUNDS; round += 1) {
    const head = await steps.auditHead(runId);
    const record = appendRecord(head, {
      tenantId: ctx.identity.tenantId,
      environment: ctx.identity.environment,
      runId,
      time: ctx.deps.clock.now().toISOString(),
      type,
      body,
    });
    const key = auditObjectKey(ctx.identity.tenantId, ctx.identity.environment, runId, record.index);
    if (await objects.putIfAbsent(key, JSON.stringify(record))) {
      await steps.advanceAuditHead(runId, record, head?.index);
      await steps.markOnce(runId, `audit#${marker}`);
      return record;
    }
    const existing = await objects.getText(key);
    if (existing === undefined) continue;
    await steps.advanceAuditHead(runId, AuditRecordSchema.parse(JSON.parse(existing)), head?.index);
  }
  throw new PlatformError('upstream_timeout', 'The audit chain kept moving; the record was not written.');
}

export type { RunEventBody };
