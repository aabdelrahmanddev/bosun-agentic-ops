import { AgentInvocationResultSchema, ErrorCodeSchema } from '@bosun/contracts';
import { z } from 'zod';

/**
 * The request and response of `POST /invocations`: the contract in `libs/contracts/src/agent-invocation.ts`,
 * plus one field the host adds until the contract carries it.
 */
export {
  AGENT_INVOCATION_VERSION,
  type AgentInvocation,
  AgentInvocationSchema,
  type AgentModelUsage,
  type AgentStopReason,
  type AgentToolCall,
} from '@bosun/contracts';

/**
 * Why a session ended with `stopReason: 'error'`, so the executor can tell a model outage (retry) from an
 * output that failed its schema (fail). The code is a platform error code; the message never quotes a prompt,
 * an output or a payload. The contract's result schema is not strict, so a reader of the current contract drops
 * this field without failing.
 */
export const AgentInvocationErrorSchema = z.object({ code: ErrorCodeSchema, message: z.string() });
export type AgentInvocationError = z.infer<typeof AgentInvocationErrorSchema>;

export const HostInvocationResultSchema = AgentInvocationResultSchema.extend({
  error: AgentInvocationErrorSchema.optional(),
});
export type HostInvocationResult = z.infer<typeof HostInvocationResultSchema>;
