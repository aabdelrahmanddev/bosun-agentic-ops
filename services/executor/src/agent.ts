import { randomBytes } from 'node:crypto';
import {
  AGENT_INVOCATION_VERSION,
  type AgentConfig,
  type AgentInvocation,
  type AgentInvocationResult,
  AgentInvocationResultSchema,
  type CompiledAgentStep,
  DEFAULT_PORT,
  type ErrorCode,
  type JsonValue,
  type ModelProfileMap,
  ModelProfilesJsonSchema,
  modelProfileArn,
  PlatformError,
  STEP_ERRORS,
  type StepTaskOf,
  type StepTaskOutput,
} from '@bosun/contracts';
import {
  buildInputMessage,
  buildRepairMessage,
  buildSystemPrompt,
  MAX_OUTPUT_TOKENS_PER_CALL,
  priceModelCall,
  resolveInput,
  StepError,
  sha256Hex,
  unfence,
  validateAgentOutput,
} from '@bosun/core';
import { ModelCallError, type ModelFailure, type ModelResponse, type ModelTurn } from './ports.ts';
import {
  appendAudit,
  completeStep,
  currentItem,
  emit,
  expressionScope,
  type RunEventBody,
  reserveBudget,
  type TaskContext,
  worstCaseModelCost,
} from './run.ts';
import { stepTimeoutMs } from './steps.ts';
import { policySessionError, renewPolicySession, signStepContext } from './tool-call.ts';
import { inSpan, traceparentOf } from './tracing.ts';

/**
 * The `step` task of kind `agent` (§6.3). Without tools it is one structured model call that the executor
 * makes itself; with tools it is a session on the tenant environment's agent host, whose every tool call
 * goes through the gateway on the `agent` lane. Either way the output is a proposal, validated against the
 * agent's output schema before any later step can read it.
 *
 * Prompt shape: core's builders (`libs/core/src/prompt.ts`), the ones the agent host and the evaluation harness
 * use, so the extraction that runs is the extraction that was evaluated. The system prompt comes from the bundle
 * only; the step input, which can carry a document a sender wrote, is a user message inside delimiters with a
 * random nonce. An instruction planted in that document arrives as data, where the model is told data goes.
 */

/** Calls of the primary model before a throttle or outage counts as sustained. */
const PRIMARY_TRIES = 2;
const BACKOFF_MS = 400;
/** Below this, what is left of the attempt is too short for a model call to answer in. */
const MIN_MODEL_CALL_MS = 1000;

/** 128 random bits for the delimiters of the untrusted-input block: a document cannot guess them. */
function delimiterNonce(): string {
  return randomBytes(16).toString('hex');
}

function agentConfig(ctx: TaskContext, step: CompiledAgentStep): AgentConfig {
  const config = ctx.bundle.agents.find((candidate) => candidate.ref === step.agent);
  if (config === undefined) throw new PlatformError('validation', `The bundle has no agent ${step.agent}.`);
  return config;
}

function failureCode(failure: ModelFailure): ErrorCode {
  if (failure === 'throttled') return 'rate_limited';
  if (failure === 'invalid_request') return 'validation';
  return 'upstream_timeout';
}

function modelCalled(
  step: CompiledAgentStep,
  itemKey: string | undefined,
  call: {
    modelId: string;
    modelRole: AgentConfig['modelRole'];
    fallback: boolean;
    inputTokens: number;
    outputTokens: number;
    latencyMs: number;
    costMicroUsd: number;
  },
): RunEventBody {
  return {
    type: 'model.called',
    stepId: step.id,
    ...(itemKey === undefined ? {} : { itemKey }),
    ...call,
  };
}

interface ReportedUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
}

/** The price of a reported usage, or `fallback` when the table has no price for the model. */
function costOf(ctx: TaskContext, modelId: string, usage: ReportedUsage, fallback: number): number {
  const tokens = {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens }),
    ...(usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens }),
  };
  try {
    return ctx.deps.prices === undefined ? fallback : priceModelCall(ctx.deps.prices, modelId, tokens);
  } catch {
    return fallback;
  }
}

/**
 * The tenant environment's application inference profiles by model id (§5.3), from the `model-profiles`
 * parameter, read through the tenant session; the parameter adapter keeps it for five minutes.
 */
async function modelProfiles(ctx: TaskContext): Promise<ModelProfileMap> {
  const parsed = ModelProfilesJsonSchema.safeParse(await ctx.scope.parameters.get('model-profiles'));
  if (!parsed.success) {
    throw new PlatformError('internal', 'The model profiles of the tenant environment are not readable.');
  }
  return parsed.data;
}

/** The profile to call `modelId` through. None deployed is a deployment fault: no call is made. */
function profileFor(profiles: ModelProfileMap, modelId: string): string {
  const arn = modelProfileArn(profiles, modelId);
  if (arn === undefined) {
    throw new PlatformError('internal', `No application inference profile is deployed for ${modelId}.`);
  }
  return arn;
}

/**
 * One model call with the budget held around it, and the fallback model only when the primary is throttled
 * or out on every try and the bundle names a fallback (§6.9). Each call goes to the tenant environment's
 * profile of its model; prices, events and traces name the model. Every try has only what is left of the
 * attempt until `endsAt`: the step's time-out bounds the attempt, not each call in it (D-040).
 */
async function converseWithFallback(
  ctx: TaskContext,
  step: CompiledAgentStep,
  config: AgentConfig,
  request: { system: string; messages: readonly ModelTurn[]; itemKey?: string; endsAt: number },
): Promise<ModelResponse> {
  const maxTokens = Math.min(MAX_OUTPUT_TOKENS_PER_CALL, config.limits.maxTokens);
  // Every model the step may call has its profile before the first call, as in the agent host: a fallback
  // without one is a deployment fault found now, not during an outage of the primary.
  const profiles = await modelProfiles(ctx);
  const primaryProfile = profileFor(profiles, config.modelId);
  const fallbackProfile =
    config.fallbackModelId === undefined ? undefined : profileFor(profiles, config.fallbackModelId);
  const candidates = [
    ...Array.from({ length: PRIMARY_TRIES }, () => ({
      modelId: config.modelId,
      profileArn: primaryProfile,
      fallback: false,
    })),
    ...(config.fallbackModelId === undefined || fallbackProfile === undefined
      ? []
      : [{ modelId: config.fallbackModelId, profileArn: fallbackProfile, fallback: true }]),
  ];
  let last: ModelCallError | undefined;
  for (const [index, candidate] of candidates.entries()) {
    if (candidate.fallback && last?.failure !== 'throttled' && last?.failure !== 'unavailable') break;
    if (index > 0 && !candidate.fallback) await ctx.deps.sleep(BACKOFF_MS * 2 ** (index - 1), ctx.signal);
    // A model that did not answer has used the attempt's time; the attempt then fails as retryable before
    // its state times it out, instead of trying again past the step's time-out.
    const timeoutMs = request.endsAt - ctx.deps.clock.now().getTime();
    if (timeoutMs < MIN_MODEL_CALL_MS) break;
    const reserved = await reserveBudget(ctx, worstCaseModelCost(ctx, candidate.modelId, maxTokens));
    try {
      const response = await inSpan(
        'bosun.model.call',
        ctx.traceId,
        { 'bosun.model': candidate.modelId, 'bosun.step': step.id, 'bosun.fallback': candidate.fallback },
        () =>
          ctx.deps.model.converse({
            modelId: candidate.modelId,
            profileArn: candidate.profileArn,
            system: request.system,
            // A copy: the caller appends the re-ask to its list after this call.
            messages: [...request.messages],
            maxTokens,
            timeoutMs,
            signal: ctx.signal,
          }),
      );
      const costMicroUsd = costOf(ctx, candidate.modelId, response, reserved);
      await ctx.scope.steps.settleBudget(ctx.task.runId, reserved, costMicroUsd);
      await emit(ctx, [
        modelCalled(step, request.itemKey, {
          modelId: candidate.modelId,
          modelRole: config.modelRole,
          fallback: candidate.fallback,
          inputTokens: response.inputTokens,
          outputTokens: response.outputTokens,
          latencyMs: response.latencyMs,
          costMicroUsd,
        }),
      ]);
      return response;
    } catch (error) {
      await ctx.scope.steps.settleBudget(ctx.task.runId, reserved, 0);
      if (!(error instanceof ModelCallError)) throw error;
      last = error;
      ctx.logger.warn('model call failed', {
        model: candidate.modelId,
        failure: error.failure,
        fallback: candidate.fallback,
      });
      if (error.failure === 'invalid_request') break;
    }
  }
  const failure = last?.failure ?? 'unavailable';
  throw new PlatformError(failureCode(failure), 'The model call did not succeed.');
}

async function runModelCall(
  ctx: TaskContext,
  step: CompiledAgentStep,
  config: AgentConfig,
  input: Record<string, JsonValue>,
  itemKey: string | undefined,
  timeoutMs: number,
): Promise<JsonValue> {
  const system = buildSystemPrompt(config);
  const messages: ModelTurn[] = [{ role: 'user', text: buildInputMessage(input, delimiterNonce()) }];
  const endsAt = ctx.deps.clock.now().getTime() + timeoutMs;
  // One corrective re-ask with the violations the validator found (§10.3); a second invalid output fails.
  for (let round = 0; round < 2; round += 1) {
    const response = await converseWithFallback(ctx, step, config, {
      system,
      messages,
      ...(itemKey === undefined ? {} : { itemKey }),
      endsAt,
    });
    const validation = validateAgentOutput(config.outputSchema, unfence(response.text));
    if (validation.valid) return validation.value;
    messages.push(
      { role: 'assistant', text: response.text },
      { role: 'user', text: buildRepairMessage(validation.errors) },
    );
  }
  throw new PlatformError('validation', 'The model output did not match the output schema.');
}

/** The session id of one agent step attempt series: derived, so a retry reaches the same session. */
export function agentSessionId(ctx: TaskContext, statePath: string): string {
  return `bosun-${sha256Hex(`${ctx.identity.tenantId}|${ctx.identity.environment}|${ctx.task.runId}|${statePath}`)}`;
}

const RUNTIME_STATUS: ReadonlyArray<readonly [(status: number) => boolean, ErrorCode]> = [
  [(status) => status === 429, 'rate_limited'],
  // 403: the host refused the run context before anything ran; 400: the body; both fail the same way again.
  [(status) => status === 400 || status === 404, 'validation'],
  [(status) => status === 401 || status === 403, 'forbidden'],
  [(status) => status >= 500, 'upstream_timeout'],
];

/**
 * Below this, a session on a renewed policy session could do no useful work in the time the attempt has left;
 * the next attempt starts on the renewed generation with the step's full time.
 */
const MIN_RENEWED_SESSION_MS = 10_000;

/**
 * A session on the agent host, renewed once if the host reports that the gateway refused the policy session
 * (`policy_session_invalidated`): the generation moves on with `renewPolicySession`, and the host is invoked
 * again with a run context signed for the new one, within the time this attempt has left. The session's own
 * tool calls go through the ledger like any other, so a call the host repeats is not sent twice.
 */
async function runSession(
  ctx: TaskContext,
  task: StepTaskOf<'step'>,
  step: CompiledAgentStep,
  config: AgentConfig,
  input: Record<string, JsonValue>,
  itemKey: string | undefined,
  timeoutMs: number,
): Promise<JsonValue> {
  const endsAt = ctx.deps.clock.now().getTime() + timeoutMs;
  let renewed = false;
  for (;;) {
    const generation = await ctx.scope.steps.generation(ctx.task.runId);
    const left = renewed ? endsAt - ctx.deps.clock.now().getTime() : timeoutMs;
    const result = await invokeHost(ctx, task, step, config, input, itemKey, left, generation);
    if (result.stopReason === 'error' && result.error?.code === 'policy_session_invalidated') {
      if (renewed || !(await renewPolicySession(ctx, generation, step.agent))) {
        throw policySessionError(generation);
      }
      if (endsAt - ctx.deps.clock.now().getTime() < MIN_RENEWED_SESSION_MS) {
        throw new StepError(
          STEP_ERRORS.retryable,
          'policy_session_invalidated: renewed, but this attempt has no time left for another session',
        );
      }
      renewed = true;
      continue;
    }
    switch (result.stopReason) {
      case 'completed': {
        const validation = validateAgentOutput(config.outputSchema, result.output);
        if (!validation.valid)
          throw new PlatformError('validation', 'The agent output did not match its schema.');
        return validation.value;
      }
      case 'policy_denied':
        throw new PlatformError('policy_denied', 'Policy refused a call the agent needed.');
      case 'error':
        // The host's code tells an outage (retry) from an output that failed its schema (fail).
        throw new PlatformError(result.error?.code ?? 'internal', 'The agent session ended with an error.');
      default:
        throw new PlatformError('validation', `The agent stopped at its limit (${result.stopReason}).`);
    }
  }
}

/**
 * One invocation of the agent host with a run context of `generation`, the budget held around it, and the
 * host's account of its model and tool calls put on the timeline. Answers the host's result.
 */
async function invokeHost(
  ctx: TaskContext,
  task: StepTaskOf<'step'>,
  step: CompiledAgentStep,
  config: AgentConfig,
  input: Record<string, JsonValue>,
  itemKey: string | undefined,
  timeoutMs: number,
  generation: number,
): Promise<AgentInvocationResult> {
  const runtimeArn = await ctx.scope.parameters.get('agent-runtime-arn');
  const invocation: AgentInvocation = {
    v: AGENT_INVOCATION_VERSION,
    runContext: await signStepContext(ctx, step.id, 'agent', Math.ceil(timeoutMs / 1000) + 60, generation),
    bundleHash: ctx.bundle.bundleHash,
    agent: step.agent,
    stepId: step.id,
    ...(itemKey === undefined ? {} : { itemKey }),
    input,
    traceId: ctx.traceId,
  };
  const reserved = await reserveBudget(ctx, worstCaseModelCost(ctx, config.modelId, config.limits.maxTokens));
  let settled = false;
  try {
    const answer = await inSpan(
      'bosun.agent.session',
      ctx.traceId,
      { 'bosun.step': step.id, 'bosun.agent': step.agent },
      (span) => {
        const traceparent = traceparentOf(span, ctx.traceId);
        return ctx.deps.agentRuntime.invoke({
          runtimeArn,
          sessionId: agentSessionId(ctx, task.statePath),
          payload: JSON.stringify(invocation),
          ...(traceparent === undefined ? {} : { traceparent }),
          timeoutMs,
          signal: ctx.signal,
        });
      },
    );
    if (answer.statusCode !== 200) {
      const code = RUNTIME_STATUS.find(([matches]) => matches(answer.statusCode))?.[1] ?? 'internal';
      throw new PlatformError(code, `The agent host answered ${answer.statusCode}.`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(answer.body);
    } catch {
      throw new PlatformError('internal', 'The agent host answered something that is not JSON.');
    }
    const result = AgentInvocationResultSchema.safeParse(parsed);
    if (!result.success) throw new PlatformError('internal', 'The agent host answered outside its contract.');
    const { usage, toolCalls } = result.data;
    const costs = usage.map((call) => costOf(ctx, call.modelId, call, 0));
    const spent = costs.reduce((sum, cost) => sum + cost, 0);
    await ctx.scope.steps.settleBudget(ctx.task.runId, reserved, usage.length === 0 ? 0 : spent);
    settled = true;
    await emit(ctx, [
      ...usage.map((call, index) =>
        modelCalled(step, itemKey, {
          modelId: call.modelId,
          modelRole: call.modelRole,
          fallback: call.fallback,
          inputTokens: call.inputTokens,
          outputTokens: call.outputTokens,
          latencyMs: call.latencyMs,
          costMicroUsd: costs[index] ?? 0,
        }),
      ),
      // The interceptor cannot emit run events; the host's account of its calls is the timeline's source.
      ...toolCalls.map(
        (call): RunEventBody => ({
          type: 'tool.called',
          stepId: step.id,
          ...(itemKey === undefined ? {} : { itemKey }),
          tool: call.tool,
          lane: 'agent',
          decision: call.decision,
          outcome: call.decision === 'denied' ? 'not_called' : 'succeeded',
          ...(call.idempotencyKey === undefined ? {} : { idempotencyKey: call.idempotencyKey }),
          latencyMs: call.latencyMs,
        }),
      ),
    ]);
    return result.data;
  } finally {
    if (!settled) await ctx.scope.steps.settleBudget(ctx.task.runId, reserved, 0);
  }
}

export async function runAgentStep(
  ctx: TaskContext,
  task: StepTaskOf<'step'>,
  step: CompiledAgentStep,
): Promise<StepTaskOutput> {
  const done = await ctx.scope.steps.getStep(task.runId, task.statePath);
  if (done !== undefined)
    return { port: done.port, ...(done.outputRef === undefined ? {} : { outputRef: done.outputRef }) };
  const config = agentConfig(ctx, step);
  const item = await currentItem(ctx);
  const input = resolveInput(step.input, await expressionScope(ctx, item === undefined ? {} : { item }));
  const itemKey = task.item?.key;
  const timeoutMs = stepTimeoutMs(ctx, step.timeoutSeconds) - 2000;
  await emit(ctx, [
    {
      type: 'step.started',
      stepId: step.id,
      ...(itemKey === undefined ? {} : { itemKey }),
      kind: 'agent',
      attempt: task.attempt + 1,
    },
  ]);
  const output =
    step.mode === 'session' || config.tools.length > 0
      ? await runSession(ctx, task, step, config, input, itemKey, timeoutMs)
      : await runModelCall(ctx, step, config, input, itemKey, timeoutMs);
  const record = await completeStep(ctx, { port: DEFAULT_PORT, output });
  await appendAudit(ctx, `agent#${task.statePath}`, 'agent.output', {
    stepId: step.id,
    ...(itemKey === undefined ? {} : { itemKey }),
    agent: step.agent,
    outputHash: record.outputHash,
  });
  await emit(ctx, [
    {
      type: 'step.completed',
      stepId: step.id,
      ...(itemKey === undefined ? {} : { itemKey }),
      attempt: task.attempt + 1,
      port: record.port,
      ...(record.outputRef === undefined ? {} : { outputRef: record.outputRef }),
      outputHash: record.outputHash,
    },
  ]);
  return { port: record.port, ...(record.outputRef === undefined ? {} : { outputRef: record.outputRef }) };
}
