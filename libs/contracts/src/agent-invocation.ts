import { z } from 'zod';
import { ContextRefSchema } from './context.ts';
import { ErrorCodeSchema } from './errors.ts';
import {
  IdempotencyKeySchema,
  McpToolNameSchema,
  ModelRoleSchema,
  StepIdSchema,
  VersionedRefSchema,
} from './ids.ts';
import { JsonObjectSchema, JsonValueSchema, Sha256HexSchema } from './primitives.ts';

/**
 * The contract between the step executor and the agent host on AgentCore Runtime (§6.8, TD-04): the JSON
 * body of `InvokeAgentRuntime` for an agent step that holds tools, and the JSON the host answers with.
 *
 * The executor signs a run context for the step with the `agent` lane and hands it over here; the host
 * verifies it with the public key before it loads anything, and sends it unchanged on every gateway call of
 * the session. The host's role can read only its tenant's bundles, so everything else the agent needs from
 * the run (the trigger document, earlier step outputs) arrives in `input`, already resolved.
 *
 * What comes back is a proposal and an account of the session. The executor trusts none of it for a
 * decision: it validates `output` against the agent's output schema, prices `usage` with its own table, and
 * every tool call listed here was already decided by the gateway, the policy engine and the interceptor.
 */

/** Version of this payload. A host refuses a version it does not know. */
export const AGENT_INVOCATION_VERSION = 1;

/** Content type of both bodies. */
export const AGENT_INVOCATION_CONTENT_TYPE = 'application/json';

export const AgentInvocationSchema = z.strictObject({
  v: z.literal(AGENT_INVOCATION_VERSION),
  /** The signed run context of this step, as a compact `SignedEnvelope`, with `lane` set to `agent`. */
  runContext: z.string().min(1),
  /** The release bundle the run was started on. The host loads the agent configuration from it. */
  bundleHash: Sha256HexSchema,
  /** `name@version` of the agent configuration in the bundle's `agents`. */
  agent: VersionedRefSchema,
  /** Must equal the `step` claim of the run context. */
  stepId: StepIdSchema,
  /** The element of a `foreach` the step runs for. */
  itemKey: z.string().min(1).max(64).optional(),
  /**
   * The step's resolved input. Untrusted content (a document a sender supplied) is data here: the host puts
   * it in a user content block, never into the system prompt with the SOP.
   */
  input: JsonObjectSchema,
  /** The run's trace, for spans and log lines. */
  traceId: z.string().min(1),
});
export type AgentInvocation = z.infer<typeof AgentInvocationSchema>;

/**
 * Why the session ended. `completed` is the model's own end of turn with an output; the others are the
 * stops the host's guard (`checkBeforeTurn`, `checkBeforeToolCall`, `checkAfterToolResult` in `libs/core`)
 * imposed. `error`: the session could not go on (a model or gateway fault the host could not absorb).
 */
export const AgentStopReasonSchema = z.enum([
  'completed',
  'max_turns',
  'max_tokens',
  'max_tool_calls',
  'policy_denied',
  'error',
]);
export type AgentStopReason = z.infer<typeof AgentStopReasonSchema>;

/** One model call of the session, as the host made it. The executor prices it from its own table. */
export const AgentModelUsageSchema = z.object({
  /** The model id actually invoked. */
  modelId: z.string().min(1),
  modelRole: ModelRoleSchema,
  /** True when the fallback model of the role was used. */
  fallback: z.boolean(),
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
  cacheReadTokens: z.int().nonnegative().optional(),
  cacheWriteTokens: z.int().nonnegative().optional(),
  latencyMs: z.int().nonnegative(),
});
export type AgentModelUsage = z.infer<typeof AgentModelUsageSchema>;

/** One tool call of the session and what the gateway decided. Never the input or the result. */
export const AgentToolCallSchema = z.object({
  tool: McpToolNameSchema,
  /** `denied`: policy or the interceptor refused it; the target was not called. */
  decision: z.enum(['allowed', 'denied']),
  /** The key the interceptor derived for a write, when the host saw it in the result. */
  idempotencyKey: IdempotencyKeySchema.optional(),
  latencyMs: z.int().nonnegative(),
});
export type AgentToolCall = z.infer<typeof AgentToolCallSchema>;

export const AgentInvocationResultSchema = z.object({
  v: z.literal(AGENT_INVOCATION_VERSION),
  /** The proposal. Absent when the session ended without one. Validated by the executor, not trusted. */
  output: JsonValueSchema.optional(),
  stopReason: AgentStopReasonSchema,
  /** In the order the calls were made. */
  usage: z.array(AgentModelUsageSchema),
  /** In the order the calls were made. */
  toolCalls: z.array(AgentToolCallSchema),
  /** The context answers the session used (§6.7), so a stale or poisoned element can be traced to the run. */
  contextRefs: z.array(ContextRefSchema),
  /**
   * With `stopReason: 'error'`: why, as a platform error code, so the executor can tell an outage (retry)
   * from an output that failed its schema (fail). The message never quotes a prompt, output or payload.
   */
  error: z.object({ code: ErrorCodeSchema, message: z.string().max(500) }).optional(),
});
export type AgentInvocationResult = z.infer<typeof AgentInvocationResultSchema>;
