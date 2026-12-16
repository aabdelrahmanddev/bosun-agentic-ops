import {
  type AgentConfig,
  type ContextRef,
  type JsonObject,
  type JsonValue,
  type McpToolName,
  McpToolNameSchema,
  type RunContextClaims,
} from '@bosun/contracts';
import {
  type AgentStop,
  type AgentUsage,
  buildInputMessage,
  buildRepairMessage,
  buildSystemPrompt,
  type Clock,
  checkAfterToolResult,
  checkBeforeToolCall,
  checkBeforeTurn,
  isoNow,
  NO_AGENT_USAGE,
  policyDeniedObservation,
  recordToolCall,
  recordTurn,
  type SchemaViolation,
  sha256Hex,
  TOOL_REFUSALS,
  unfence,
  validateAgentOutput,
} from '@bosun/core';

import {
  AfterModelCallEvent,
  AfterToolCallEvent,
  AfterToolsEvent,
  Agent,
  type AgentResult,
  BeforeModelCallEvent,
  BeforeToolCallEvent,
  ContextWindowOverflowError,
  JsonBlock,
  MaxTokensError,
  type Model,
  ModelThrottledError,
  NullConversationManager,
  TextBlock,
  type Tool,
  ToolResultBlock,
  type ToolResultContent,
} from '@strands-agents/sdk';
import { CONTEXT_TOOL_NAMES } from './adapters/context-mcp.ts';
import { isPolicySessionInvalidated } from './gateway.ts';
import type { AgentInvocationError, AgentModelUsage, AgentStopReason, AgentToolCall } from './invocation.ts';
import { errorName, type Logger } from './logger.ts';
import { createRetryStrategy, isFallbackError, type ModelRetrySettings, selectModels } from './model.ts';
import { newDelimiterNonce } from './prompt.ts';

/**
 * One agent step: the Strands loop with the platform's guard around it (§6.8, §9.3, §10.3).
 *
 * The guard is `libs/core/src/agent-guard.ts`, applied through the SDK's hooks:
 * - before each model call, `checkBeforeTurn` (turns and tokens); a stop cancels the call;
 * - before each tool call, `checkBeforeToolCall` (allow-list and tool-call count); a refusal never reaches
 *   the gateway, and the model sees an error observation;
 * - after each tool result, `checkAfterToolResult`; a policy denial replaces the result with a fixed
 *   `PolicyDenied` observation, closes the tools, and allows one more model turn without tools so the agent
 *   can report. A second attempt at any tool is refused locally.
 * The final text is checked with `validateAgentOutput`; one corrective re-ask is allowed, then the step fails.
 *
 * A gateway 409 (the policy session was invalidated by a change of a temporal policy) ends the session at once:
 * no further tool or model call, and the result is `stopReason: 'error'` with `policy_session_invalidated`, so
 * the executor renews the session and invokes the host again. The session's headers cannot change mid-session.
 */

/** What the model would be shown for a call after the policy session ended; the turn ends before it is. */
const SESSION_ENDED = 'Refused by the platform: the policy session has ended.';

export const POLICY_SESSION_INVALIDATED: AgentInvocationError = {
  code: 'policy_session_invalidated',
  message: 'The gateway refused the policy session; the executor renews it.',
};

export interface AgentRunInput {
  readonly config: AgentConfig;
  readonly claims: RunContextClaims;
  readonly input: JsonObject;
  /** The gateway tools, already narrowed to the allow-list. */
  readonly gatewayTools: readonly Tool[];
  /** `SearchAgentContext`, `TraverseAgentContext` under the persona role; empty without live context. */
  readonly contextTools: readonly Tool[];
  readonly primaryModel: Model;
  readonly fallbackModel: Model | undefined;
  readonly modelRetry: ModelRetrySettings;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly signal: AbortSignal;
  readonly traceAttributes: Readonly<Record<string, string>>;
}

export interface AgentRunOutcome {
  readonly stopReason: AgentStopReason;
  readonly output?: JsonValue;
  readonly error?: AgentInvocationError;
  readonly usage: readonly AgentModelUsage[];
  readonly toolCalls: readonly AgentToolCall[];
  readonly contextRefs: readonly ContextRef[];
  readonly guardUsage: AgentUsage;
  readonly repairAttempted: boolean;
  readonly fallbackUsed: boolean;
}

type Phase = 'main' | 'repair';

/** The guard's state for one invocation. Mutated only by the hooks registered in `attach`. */
class StepGuard {
  usage: AgentUsage = NO_AGENT_USAGE;
  /** The first stop. Once set, no tool is called again. */
  stop: AgentStop | undefined;
  phase: Phase = 'main';
  /** Successful model calls since the denial, and in the repair phase: each is allowed exactly one. */
  callsAfterDenial = 0;
  repairCalls = 0;
  /** True when the host, not the model, ended the turn: the last message is then not an output. */
  endedByHost = false;
  /** True once the gateway refused the policy session: nothing more is called, tool or model. */
  sessionInvalidated = false;

  readonly modelUsage: AgentModelUsage[] = [];
  readonly toolCalls: AgentToolCall[] = [];
  readonly contextRefs: ContextRef[] = [];

  #cancelledCall = false;
  #callStartedAt = 0;
  readonly #toolStartedAt = new Map<string, number>();
  readonly #refused = new Set<string>();
  readonly #allowed: readonly McpToolName[];
  private readonly run: AgentRunInput;
  private readonly fallbackModel: Model | undefined;

  constructor(run: AgentRunInput, fallbackModel: Model | undefined) {
    this.run = run;
    this.fallbackModel = fallbackModel;
    // The model may call what both the agent's configuration and the signed run context allow.
    const signed = new Set<string>(run.claims.tools);
    this.#allowed = run.config.tools.filter((tool) => signed.has(tool));
  }

  attach(agent: Agent): void {
    agent.addHook(BeforeModelCallEvent, (event) => this.#beforeModelCall(event));
    agent.addHook(AfterModelCallEvent, (event) => this.#afterModelCall(event));
    agent.addHook(BeforeToolCallEvent, (event) => this.#beforeToolCall(event));
    agent.addHook(AfterToolCallEvent, (event) => this.#afterToolCall(event));
    agent.addHook(AfterToolsEvent, (event) => this.#afterTools(event));
  }

  #now(): number {
    return this.run.clock.now().getTime();
  }

  #cancelModelCall(event: BeforeModelCallEvent, reason: string): void {
    event.cancel = `Stopped by the platform: ${reason}.`;
    this.#cancelledCall = true;
    this.endedByHost = true;
  }

  #beforeModelCall(event: BeforeModelCallEvent): void {
    this.#callStartedAt = this.#now();
    const reason = this.#modelCallStop();
    if (reason !== undefined) this.#cancelModelCall(event, reason);
  }

  /** Why the next model call may not be made, or undefined when it may. */
  #modelCallStop(): string | undefined {
    if (this.sessionInvalidated) return 'policy session invalidated';
    if (this.phase === 'repair' && this.repairCalls >= 1) return 'repair turn used';
    if (this.stop === 'policy_denied' && this.phase === 'main' && this.callsAfterDenial >= 1) {
      return 'report turn used';
    }
    if (this.stop !== undefined && this.stop !== 'policy_denied') return this.stop;
    const decision = checkBeforeTurn(this.run.config.limits, this.usage);
    if (decision.proceed) return undefined;
    // A denial stays the reason when the report turn is cut by a limit: the denial is what ended the work.
    this.stop ??= decision.stop;
    return decision.stop;
  }

  #afterModelCall(event: AfterModelCallEvent): void {
    if (this.#cancelledCall) {
      // The SDK reports a cancelled call with a synthetic message; it was never sent to a model.
      this.#cancelledCall = false;
      return;
    }
    if (event.stopData === undefined) {
      if (event.error !== undefined) {
        this.run.logger.warn('model call failed', {
          error: errorName(event.error),
          attempt: event.attemptCount,
          fallbackCandidate: isFallbackError(event.error),
        });
      }
      return;
    }
    const tokens = event.stopData.message.metadata?.usage;
    const inputTokens = tokens?.inputTokens ?? 0;
    const outputTokens = tokens?.outputTokens ?? 0;
    this.usage = recordTurn(this.usage, { inputTokens, outputTokens });
    const fallback = this.fallbackModel !== undefined && event.model === this.fallbackModel;
    const modelId = fallback ? (this.run.config.fallbackModelId ?? 'unknown') : this.run.config.modelId;
    this.modelUsage.push({
      modelId,
      modelRole: this.run.config.modelRole,
      fallback,
      inputTokens,
      outputTokens,
      ...(tokens?.cacheReadInputTokens === undefined ? {} : { cacheReadTokens: tokens.cacheReadInputTokens }),
      ...(tokens?.cacheWriteInputTokens === undefined
        ? {}
        : { cacheWriteTokens: tokens.cacheWriteInputTokens }),
      latencyMs: Math.max(0, this.#now() - this.#callStartedAt),
    });
    if (this.phase === 'repair') this.repairCalls += 1;
    else if (this.stop === 'policy_denied') this.callsAfterDenial += 1;
  }

  #beforeToolCall(event: BeforeToolCallEvent): void {
    this.#toolStartedAt.set(event.toolUse.toolUseId, this.#now());
    const refusal = this.#toolRefusal(event);
    if (refusal !== undefined) {
      event.cancel = refusal;
      this.#refused.add(event.toolUse.toolUseId);
    }
  }

  /** The observation that replaces the call when the host refuses it, or undefined when it goes out. */
  #toolRefusal(event: BeforeToolCallEvent): string | undefined {
    const { name } = event.toolUse;
    if (this.sessionInvalidated) return SESSION_ENDED;
    if (this.phase === 'repair') return TOOL_REFUSALS.inRepair;
    if (this.stop === 'policy_denied') return TOOL_REFUSALS.afterDenial;
    if (this.stop !== undefined) return TOOL_REFUSALS.limitReached;

    if (CONTEXT_TOOL_NAMES.has(name)) {
      // Context tools are not gateway tools (no `<target>___` name), so they are not on the allow-list; they are
      // offered by the live-context setting. They count against the same tool-call limit.
      if (event.tool === undefined) return TOOL_REFUSALS.notOffered(name);
      if (this.usage.toolCalls >= this.run.config.limits.maxToolCalls) {
        this.stop = 'max_tool_calls';
        return TOOL_REFUSALS.limitReached;
      }
      this.usage = recordToolCall(this.usage);
      return undefined;
    }

    const decision = checkBeforeToolCall(
      { tools: [...this.#allowed], limits: this.run.config.limits },
      this.usage,
      name,
    );
    if (!decision.proceed) {
      if (decision.stop === 'tool_not_allowed') {
        // Not a stop (§10.3): the attempt is counted and answered, and the loop goes on.
        this.usage = recordToolCall(this.usage);
        this.run.logger.warn('tool refused locally', { tool: name.slice(0, 128), reason: 'not_allowed' });
        return TOOL_REFUSALS.notAllowed(name);
      }
      this.stop = decision.stop;
      return TOOL_REFUSALS.limitReached;
    }
    this.usage = recordToolCall(this.usage);
    // Allowed but not listed by the gateway: the SDK would answer "not found"; refuse explicitly instead.
    return event.tool === undefined ? TOOL_REFUSALS.notOffered(name) : undefined;
  }

  #afterToolCall(event: AfterToolCallEvent): void {
    const { name, toolUseId, input } = event.toolUse;
    if (this.#refused.has(toolUseId)) return;
    const latencyMs = Math.max(0, this.#now() - (this.#toolStartedAt.get(toolUseId) ?? this.#now()));
    const isError = event.result.status === 'error';
    const text = resultText(event.result.content);

    if (CONTEXT_TOOL_NAMES.has(name)) {
      if (!isError) this.contextRefs.push(this.#contextRef(input, text));
      return;
    }

    const toolName = McpToolNameSchema.safeParse(name);
    if (isPolicySessionInvalidated(event.error)) {
      // Not called: the engine refused the session before the target. Recorded as refused, for the timeline.
      this.sessionInvalidated = true;
      this.run.logger.warn('policy session invalidated; ending the session', { tool: name });
      event.result = new ToolResultBlock({
        toolUseId,
        status: 'error',
        content: [new TextBlock(SESSION_ENDED)],
      });
      if (toolName.success) this.toolCalls.push({ tool: toolName.data, decision: 'denied', latencyMs });
      return;
    }
    const decision = checkAfterToolResult({ isError, text });
    if (!decision.proceed) {
      this.stop ??= decision.stop;
      this.run.logger.info('tool call denied by policy', { tool: name });
      // The model sees a fixed observation, not the gateway's text, so the SOP's `PolicyDenied` rule applies.
      event.result = new ToolResultBlock({
        toolUseId,
        status: 'error',
        content: [new TextBlock(policyDeniedObservation(name))],
      });
      if (toolName.success) this.toolCalls.push({ tool: toolName.data, decision: 'denied', latencyMs });
      return;
    }
    if (toolName.success) this.toolCalls.push({ tool: toolName.data, decision: 'allowed', latencyMs });
  }

  #afterTools(event: AfterToolsEvent): void {
    const end =
      this.sessionInvalidated ||
      this.phase === 'repair' ||
      (this.stop !== undefined && this.stop !== 'policy_denied') ||
      (this.stop === 'policy_denied' && this.callsAfterDenial >= 1);
    if (end) {
      // Halt without another model call. The text is the host's, so the last message is not an output.
      event.endTurn = 'Stopped by the platform.';
      this.endedByHost = true;
    }
  }

  #contextRef(input: unknown, answer: string): ContextRef {
    const query =
      typeof input === 'object' && input !== null && 'query' in input && typeof input.query === 'string'
        ? input.query
        : JSON.stringify(input);
    return {
      query: (query === '' ? '(empty)' : query).slice(0, 2000),
      resultHash: sha256Hex(answer),
      ontologyVersion: this.run.config.contextPack.ontologyVersion,
      // The answer carries no freshness field the host knows of, so the time it was received stands in for the
      // freshness of its sources.
      asOf: isoNow(this.run.clock),
      persona: this.run.claims.obo,
    };
  }
}

function resultText(content: readonly ToolResultContent[]): string {
  return content
    .map((block) => {
      if (block instanceof TextBlock) return block.text;
      if (block instanceof JsonBlock) return JSON.stringify(block.json);
      return '';
    })
    .join('\n');
}

function messageText(result: AgentResult): string {
  return result.lastMessage.content
    .map((block) => (block instanceof TextBlock ? block.text : ''))
    .join('')
    .trim();
}

type TurnVerdict =
  | { readonly kind: 'output'; readonly value: JsonValue }
  | { readonly kind: 'invalid'; readonly violations: readonly SchemaViolation[] }
  | { readonly kind: 'stopped' }
  | { readonly kind: 'guardrail' }
  | { readonly kind: 'cancelled' };

function judge(result: AgentResult, guard: StepGuard, config: AgentConfig): TurnVerdict {
  const reason = result.stopReason;
  if (reason === 'guardrailIntervened' || reason === 'contentFiltered' || reason === 'refusal') {
    return { kind: 'guardrail' };
  }
  if (reason === 'cancelled') return { kind: 'cancelled' };
  if (guard.endedByHost) return { kind: 'stopped' };
  const validation = validateAgentOutput(config.outputSchema, unfence(messageText(result)));
  return validation.valid
    ? { kind: 'output', value: validation.value }
    : { kind: 'invalid', violations: validation.errors };
}

export async function runAgent(run: AgentRunInput): Promise<AgentRunOutcome> {
  const logger = run.logger;
  const selection = selectModels(run.primaryModel, run.fallbackModel, (error) =>
    logger.warn('switching to the fallback model', { error: errorName(error) }),
  );
  const guard = new StepGuard(run, selection.fallback);
  const agent = new Agent({
    model: selection.agentModel,
    tools: [...run.gatewayTools, ...run.contextTools],
    systemPrompt: buildSystemPrompt(run.config),
    name: 'bosun-agent',
    printer: false,
    // Explicitly no sandbox: the host must not get shell or file tools whatever the SDK's default becomes.
    sandbox: false,
    // One call at a time, so a denial refuses the calls after it in the same batch before they are sent.
    toolExecutor: 'sequential',
    // No trimming: the limits bound the conversation, and a trimmed history could drop the delimited input.
    conversationManager: new NullConversationManager(),
    retryStrategy: createRetryStrategy(run.modelRetry),
    traceAttributes: { ...run.traceAttributes },
  });
  guard.attach(agent);

  let repairAttempted = false;
  const outcome = (
    stopReason: AgentStopReason,
    extra: { output?: JsonValue; error?: AgentInvocationError } = {},
  ): AgentRunOutcome => ({
    stopReason,
    ...extra,
    usage: guard.modelUsage,
    toolCalls: guard.toolCalls,
    contextRefs: guard.contextRefs,
    guardUsage: guard.usage,
    repairAttempted,
    fallbackUsed: guard.modelUsage.some((call) => call.fallback),
  });
  const stopOutcome = (): AgentRunOutcome => {
    const stop = guard.stop;
    if (stop === 'policy_denied') return outcome('policy_denied');
    if (stop === 'max_turns' || stop === 'max_tokens' || stop === 'max_tool_calls') return outcome(stop);
    return outcome('error', { error: { code: 'internal', message: 'The loop ended without an output.' } });
  };

  try {
    let result = await agent.invoke(buildInputMessage(run.input, newDelimiterNonce()), {
      cancelSignal: run.signal,
    });
    if (guard.sessionInvalidated) return outcome('error', { error: POLICY_SESSION_INVALIDATED });
    let verdict = judge(result, guard, run.config);

    if (verdict.kind === 'invalid') {
      repairAttempted = true;
      guard.phase = 'repair';
      guard.endedByHost = false;
      logger.info('output failed its schema; one repair attempt', { violations: verdict.violations.length });
      result = await agent.invoke(buildRepairMessage(verdict.violations), { cancelSignal: run.signal });
      if (guard.sessionInvalidated) return outcome('error', { error: POLICY_SESSION_INVALIDATED });
      verdict = judge(result, guard, run.config);
    }

    switch (verdict.kind) {
      case 'output':
        return outcome(guard.stop === 'policy_denied' ? 'policy_denied' : 'completed', {
          output: verdict.value,
        });
      case 'stopped':
        return stopOutcome();
      case 'invalid':
        if (guard.stop === 'policy_denied') return outcome('policy_denied');
        return outcome('error', {
          error: {
            code: 'validation',
            message: `The output failed its schema after one repair attempt (${verdict.violations.length} violations).`,
          },
        });
      case 'guardrail':
        // A guardrail block is a content-policy decision: retrying would be blocked again.
        return outcome('error', {
          error: { code: 'policy_denied', message: 'A guardrail blocked the model turn.' },
        });
      case 'cancelled':
        return outcome('error', { error: { code: 'deadline_exceeded', message: 'The step was cancelled.' } });
    }
  } catch (error) {
    if (guard.sessionInvalidated) return outcome('error', { error: POLICY_SESSION_INVALIDATED });
    return outcome('error', { error: classifyRunError(error, run.signal, logger) });
  }
}

function classifyRunError(error: unknown, signal: AbortSignal, logger: Logger): AgentInvocationError {
  logger.warn('agent loop failed', { error: errorName(error) });
  if (signal.aborted) return { code: 'deadline_exceeded', message: 'The step was cancelled.' };
  if (error instanceof MaxTokensError) {
    return { code: 'validation', message: 'The model reply was cut off at the output token limit.' };
  }
  if (error instanceof ContextWindowOverflowError) {
    return { code: 'validation', message: 'The conversation exceeded the model context window.' };
  }
  if (isFallbackError(error)) {
    return isThrottling(error)
      ? { code: 'rate_limited', message: 'The model is throttling.' }
      : { code: 'upstream_timeout', message: 'The model is unavailable.' };
  }
  return { code: 'internal', message: 'The agent loop failed.' };
}

function isThrottling(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth += 1) {
    if (current instanceof ModelThrottledError) return true;
    if ('name' in current && current.name === 'ThrottlingException') return true;
    current = 'cause' in current ? current.cause : undefined;
  }
  return false;
}
