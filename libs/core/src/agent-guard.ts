import type { AgentConfig, AgentLimits, JsonSchema, JsonValue } from '@bosun/contracts';
import { JsonValueSchema } from '@bosun/contracts';
import { type SchemaViolation, validateJsonSchema } from './json-schema.ts';

/**
 * The checks the agent host applies around the model loop (§6.8, §9.3). They are pure, so the host is a thin
 * loop around them and the same checks run in tests without a model.
 *
 * None of them is the enforcement point: the gateway, policy and the interceptor decide every call whatever
 * the host does. These keep an agent inside its step: its tools, its limits, its output type, and a stop
 * when policy says no.
 */

// --- Tools ------------------------------------------------------------------------------------------

/**
 * The tools the model is shown: those the gateway lists that are also on the agent's allow-list. A tool the
 * model never sees cannot be asked for by accident, and the allow-list in the run context refuses it anyway.
 */
export function filterAllowedTools<Tool extends { readonly name: string }>(
  listed: readonly Tool[],
  config: Pick<AgentConfig, 'tools'>,
): readonly Tool[] {
  const allowed = new Set<string>(config.tools);
  return listed.filter((tool) => allowed.has(tool.name));
}

// --- Limits -----------------------------------------------------------------------------------------

/** What one agent step has used so far. */
export interface AgentUsage {
  /** Model turns started. */
  readonly turns: number;
  /** Input plus output tokens. */
  readonly tokens: number;
  /** Tool calls made. */
  readonly toolCalls: number;
}

export const NO_AGENT_USAGE: AgentUsage = { turns: 0, tokens: 0, toolCalls: 0 };

export function recordTurn(
  usage: AgentUsage,
  turn: { inputTokens: number; outputTokens: number },
): AgentUsage {
  return { ...usage, turns: usage.turns + 1, tokens: usage.tokens + turn.inputTokens + turn.outputTokens };
}

export function recordToolCall(usage: AgentUsage): AgentUsage {
  return { ...usage, toolCalls: usage.toolCalls + 1 };
}

export type AgentStop =
  | 'max_turns'
  | 'max_tokens'
  | 'max_tool_calls'
  /** The model asked for a tool that is not on the agent's allow-list. */
  | 'tool_not_allowed'
  /** Policy or the interceptor refused a tool call. */
  | 'policy_denied';

export type GuardDecision =
  { readonly proceed: true } | { readonly proceed: false; readonly stop: AgentStop };

const PROCEED: GuardDecision = { proceed: true };

/** Asked before each model turn. */
export function checkBeforeTurn(limits: AgentLimits, usage: AgentUsage): GuardDecision {
  if (usage.turns >= limits.maxTurns) return { proceed: false, stop: 'max_turns' };
  if (usage.tokens >= limits.maxTokens) return { proceed: false, stop: 'max_tokens' };
  return PROCEED;
}

/**
 * Asked before each tool call the model requests. A tool outside the allow-list is not a stop: the host
 * answers the model with an error observation and counts the attempt (§10.3, hallucinated tool call), so the
 * decision says `tool_not_allowed` and the caller continues the loop without calling anything.
 */
export function checkBeforeToolCall(
  config: Pick<AgentConfig, 'tools' | 'limits'>,
  usage: AgentUsage,
  toolName: string,
): GuardDecision {
  if (!config.tools.some((tool) => tool === toolName)) return { proceed: false, stop: 'tool_not_allowed' };
  if (usage.toolCalls >= config.limits.maxToolCalls) return { proceed: false, stop: 'max_tool_calls' };
  return PROCEED;
}

// --- Denials ----------------------------------------------------------------------------------------

/**
 * The text of a denial by the gateway's policy engine, as the design quotes it (§7.2). The AWS pages say the
 * text is fixed and do not print it, so this value is from the design and is confirmed by the gateway
 * conformance test; pass the observed text to `isPolicyDenied` if it differs.
 */
export const GATEWAY_DENIAL_TEXT = 'Tool Execution Denied';

/** Error codes of the platform's own interceptor that mean "refused", as it writes them in its error body. */
const DENIAL_CODES = new Set([
  'policy_denied',
  'approval_required',
  'approval_invalid',
  'idempotency_conflict',
]);

/** A tool result as the MCP client hands it to the host. */
export interface ToolObservation {
  readonly isError: boolean;
  /** The text content of the result. */
  readonly text: string;
}

/** True when a tool result is a refusal by policy or by the interceptor, not a failure of the tool. */
export function isPolicyDenied(
  observation: ToolObservation,
  denialText: string = GATEWAY_DENIAL_TEXT,
): boolean {
  if (!observation.isError) return false;
  if (observation.text.includes(denialText)) return true;
  try {
    const parsed = JsonValueSchema.safeParse(JSON.parse(observation.text));
    const body = parsed.success ? parsed.data : null;
    const error = typeof body === 'object' && body !== null && !Array.isArray(body) ? body.error : undefined;
    const code =
      typeof error === 'object' && error !== null && !Array.isArray(error) ? error.code : undefined;
    return typeof code === 'string' && DENIAL_CODES.has(code);
  } catch {
    return false;
  }
}

/**
 * Asked after each tool result. A denial ends the loop: the agent does not look for another way to the same
 * effect, it returns a proposal that says it was stopped, and the workflow decides what follows.
 */
export function checkAfterToolResult(observation: ToolObservation, denialText?: string): GuardDecision {
  return isPolicyDenied(observation, denialText) ? { proceed: false, stop: 'policy_denied' } : PROCEED;
}

// --- Output -----------------------------------------------------------------------------------------

export type OutputValidation =
  | { readonly valid: true; readonly value: JsonValue }
  | { readonly valid: false; readonly errors: readonly SchemaViolation[] };

/**
 * Validates what the model returned against the agent's output schema. The input is `unknown` because it
 * comes from a model: text that is not JSON, or JSON of the wrong shape, is an invalid output with the
 * violations to quote in the one corrective re-ask (§10.3).
 */
export function validateAgentOutput(schema: JsonSchema, output: unknown): OutputValidation {
  let candidate = output;
  if (typeof output === 'string') {
    try {
      candidate = JSON.parse(output);
    } catch {
      return { valid: false, errors: [{ path: '', message: 'the output is not JSON' }] };
    }
  }
  const json = JsonValueSchema.safeParse(candidate);
  if (!json.success)
    return { valid: false, errors: [{ path: '', message: 'the output is not a JSON value' }] };
  const result = validateJsonSchema(schema, json.data);
  return result.valid ? { valid: true, value: json.data } : { valid: false, errors: result.errors };
}
