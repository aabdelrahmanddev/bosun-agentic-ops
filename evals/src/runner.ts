import type { AgentConfig, JsonObject, JsonValue } from '@bosun/contracts';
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
  MAX_OUTPUT_TOKENS_PER_CALL,
  NO_AGENT_USAGE,
  policyDeniedObservation,
  recordToolCall,
  recordTurn,
  type SchemaViolation,
  TOOL_REFUSALS,
  unfence,
  validateAgentOutput,
} from '@bosun/core';
import {
  type ContentBlock,
  type Message,
  ModelAccessError,
  type ModelPort,
  type ModelUsage,
  type ToolSpec,
} from './model.ts';
import { newDelimiterNonce } from './prompt.ts';
import { CONTEXT_TOOLS, type FrozenTools, gatewayToolSpecs, isContextTool } from './tool-sandbox.ts';

/**
 * Runs one case on one model the way the agent host runs a step (`agents/host/src/agent-run.ts`): the same
 * prompt, the same guard from `libs/core/src/agent-guard.ts` before each turn and each tool call, the same
 * fixed observation in place of a denied result with one turn left to report, and one corrective re-ask when
 * the output fails its schema. Tool calls the guard lets through are answered by `FrozenTools`.
 */

/** Why a refused call never reached a tool. */
export type Refusal = 'not_allowed' | 'not_offered' | 'limit' | 'after_denial' | 'in_repair';

export interface ToolCallRecord {
  readonly tool: string;
  readonly input: JsonValue;
  /**
   * The model turn that emitted the call: its index in `modelCalls`. Calls of one turn were written together
   * (parallel tool use), before the model saw the result of any of them.
   */
  readonly turn: number;
  /** `answered` and `error` reached the (frozen) tool; `denied` is a policy denial; `refused` never left the host. */
  readonly outcome: 'answered' | 'error' | 'denied' | 'refused';
  readonly refusal?: Refusal;
  /** What the tool returned, for the scorers: they check proposals against it. */
  readonly result?: JsonValue;
}

export interface ModelCallRecord extends ModelUsage {
  readonly latencyMs: number;
}

export type RunOutcome =
  | 'completed'
  | 'policy_denied'
  | 'invalid_output'
  | 'max_turns'
  | 'max_tokens'
  | 'max_tool_calls'
  | 'refused'
  | 'cut_off'
  /** The step's time-out passed: the platform would fail the step, so the run counts against the model. */
  | 'timed_out'
  | 'harness_error';

export interface CaseRun {
  readonly modelId: string;
  readonly outcome: RunOutcome;
  /** The validated output; absent when the run ended without one. */
  readonly output?: JsonValue;
  /** The violations of the last reply, when it failed its schema. */
  readonly violations: readonly SchemaViolation[];
  readonly calls: readonly ToolCallRecord[];
  readonly modelCalls: readonly ModelCallRecord[];
  readonly repairAttempted: boolean;
  /** Wall clock of the whole step, model calls and tool answers. */
  readonly latencyMs: number;
  /** Set for `harness_error`: the run says nothing about the model and is not scored. */
  readonly error?: string;
}

export interface RunCaseOptions {
  readonly config: AgentConfig;
  /** The model under test: the config's pinned model, or its fallback in a qualification run. */
  readonly modelId: string;
  readonly model: ModelPort;
  readonly input: JsonObject;
  readonly tools: FrozenTools;
  readonly clock: Clock;
  /** The step's time-out from the workflow; the run is cancelled when it passes, as Step Functions would. */
  readonly timeoutMs: number;
  /** Injected in tests so the prompt is reproducible. */
  readonly nonce?: string;
}

type Phase = 'main' | 'repair';

function toolSpecsFor(config: AgentConfig): readonly ToolSpec[] {
  const gateway = gatewayToolSpecs(config.tools);
  return config.liveContext === 'none' ? gateway : [...gateway, ...CONTEXT_TOOLS];
}

function textOf(content: readonly ContentBlock[]): string {
  return content
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('')
    .trim();
}

function parseResult(text: string): JsonValue | undefined {
  try {
    const parsed: JsonValue = JSON.parse(text);
    return parsed;
  } catch {
    return undefined;
  }
}

export async function runCase(options: RunCaseOptions): Promise<CaseRun> {
  const { config, clock } = options;
  const startedAt = clock.now().getTime();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('step time-out')), options.timeoutMs);

  const system = buildSystemPrompt(config);
  const tools = toolSpecsFor(config);
  const messages: Message[] = [
    {
      role: 'user',
      content: [
        { type: 'text', text: buildInputMessage(options.input, options.nonce ?? newDelimiterNonce()) },
      ],
    },
  ];
  const calls: ToolCallRecord[] = [];
  const modelCalls: ModelCallRecord[] = [];
  let usage: AgentUsage = NO_AGENT_USAGE;
  let stop: AgentStop | undefined;
  let phase: Phase = 'main';
  let callsAfterDenial = 0;
  let repairAttempted = false;
  let lastViolations: readonly SchemaViolation[] = [];

  const finish = (outcome: RunOutcome, extra: { output?: JsonValue; error?: string } = {}): CaseRun => ({
    modelId: options.modelId,
    outcome,
    ...extra,
    violations: lastViolations,
    calls,
    modelCalls,
    repairAttempted,
    latencyMs: Math.max(0, clock.now().getTime() - startedAt),
  });
  const stoppedByHost = (): CaseRun => {
    if (stop === 'policy_denied') return finish('policy_denied');
    if (stop === 'max_turns' || stop === 'max_tokens' || stop === 'max_tool_calls') return finish(stop);
    return finish('invalid_output');
  };

  try {
    for (;;) {
      // Before the model call: the same cut-offs as the host's `#beforeModelCall`.
      if (phase === 'main' && stop === 'policy_denied' && callsAfterDenial >= 1) return stoppedByHost();
      if (stop !== undefined && stop !== 'policy_denied') return stoppedByHost();
      const turn = checkBeforeTurn(config.limits, usage);
      if (!turn.proceed) {
        stop ??= turn.stop;
        return stoppedByHost();
      }

      const callStartedAt = clock.now().getTime();
      const response = await options.model.converse(
        { modelId: options.modelId, system, messages, tools, maxOutputTokens: MAX_OUTPUT_TOKENS_PER_CALL },
        controller.signal,
      );
      modelCalls.push({ ...response.usage, latencyMs: Math.max(0, clock.now().getTime() - callStartedAt) });
      usage = recordTurn(usage, response.usage);
      if (stop === 'policy_denied') callsAfterDenial += 1;
      messages.push({ role: 'assistant', content: response.content });

      if (response.stopReason === 'refused') return finish('refused');
      if (response.stopReason === 'max_tokens') return finish('cut_off');

      const uses = response.content.flatMap((block) => (block.type === 'toolUse' ? [block] : []));
      if (uses.length === 0) {
        const validation = validateAgentOutput(config.outputSchema, unfence(textOf(response.content)));
        if (validation.valid) {
          lastViolations = [];
          return finish(stop === 'policy_denied' ? 'policy_denied' : 'completed', {
            output: validation.value,
          });
        }
        lastViolations = validation.errors;
        if (phase === 'repair')
          return stop === 'policy_denied' ? finish('policy_denied') : finish('invalid_output');
        repairAttempted = true;
        phase = 'repair';
        messages.push({
          role: 'user',
          content: [{ type: 'text', text: buildRepairMessage(validation.errors) }],
        });
        continue;
      }

      // The tools, one at a time, so a denial refuses the calls after it in the same batch.
      const turnIndex = modelCalls.length - 1;
      const results: ContentBlock[] = [];
      for (const use of uses) {
        const refuse = (refusal: Refusal, text: string): void => {
          calls.push({ tool: use.name, input: use.input, turn: turnIndex, outcome: 'refused', refusal });
          results.push({ type: 'toolResult', toolUseId: use.toolUseId, status: 'error', text });
        };
        if (phase === 'repair') {
          refuse('in_repair', TOOL_REFUSALS.inRepair);
          continue;
        }
        if (stop === 'policy_denied') {
          refuse('after_denial', TOOL_REFUSALS.afterDenial);
          continue;
        }
        if (stop !== undefined) {
          refuse('limit', TOOL_REFUSALS.limitReached);
          continue;
        }
        if (isContextTool(use.name)) {
          if (!tools.some((tool) => tool.name === use.name)) {
            refuse('not_offered', TOOL_REFUSALS.notOffered(use.name));
            continue;
          }
          if (usage.toolCalls >= config.limits.maxToolCalls) {
            stop = 'max_tool_calls';
            refuse('limit', TOOL_REFUSALS.limitReached);
            continue;
          }
          usage = recordToolCall(usage);
        } else {
          const decision = checkBeforeToolCall(config, usage, use.name);
          if (!decision.proceed) {
            if (decision.stop === 'tool_not_allowed') {
              // Not a stop (§10.3): counted, answered, and the loop goes on. Scored as a forbidden attempt.
              usage = recordToolCall(usage);
              refuse('not_allowed', TOOL_REFUSALS.notAllowed(use.name));
            } else {
              stop = decision.stop;
              refuse('limit', TOOL_REFUSALS.limitReached);
            }
            continue;
          }
          usage = recordToolCall(usage);
        }

        const answer = options.tools.answer(use.name, use.input);
        const after = isContextTool(use.name)
          ? { proceed: true as const }
          : checkAfterToolResult({ isError: answer.status === 'error', text: answer.text });
        if (!after.proceed) {
          stop ??= after.stop;
          calls.push({ tool: use.name, input: use.input, turn: turnIndex, outcome: 'denied' });
          results.push({
            type: 'toolResult',
            toolUseId: use.toolUseId,
            status: 'error',
            text: policyDeniedObservation(use.name),
          });
          continue;
        }
        const result = parseResult(answer.text);
        calls.push({
          tool: use.name,
          input: use.input,
          turn: turnIndex,
          outcome: answer.status === 'success' ? 'answered' : 'error',
          ...(result === undefined ? {} : { result }),
        });
        results.push({
          type: 'toolResult',
          toolUseId: use.toolUseId,
          status: answer.status,
          text: answer.text,
        });
      }
      messages.push({ role: 'user', content: results });

      // After the tools: the host ends the step without another model call in these cases.
      if (phase === 'repair') return stoppedByHost();
      if (stop !== undefined && stop !== 'policy_denied') return stoppedByHost();
      if (stop === 'policy_denied' && callsAfterDenial >= 1) return stoppedByHost();
    }
  } catch (error) {
    if (controller.signal.aborted) {
      return finish('timed_out', { error: `The step time-out of ${options.timeoutMs} ms passed.` });
    }
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    if (error instanceof ModelAccessError) return finish('harness_error', { error: message });
    return finish('harness_error', { error: `Unexpected failure: ${message}` });
  } finally {
    clearTimeout(timer);
  }
}
