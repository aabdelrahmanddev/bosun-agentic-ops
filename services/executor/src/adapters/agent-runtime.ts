import { type BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';
import { AGENT_INVOCATION_CONTENT_TYPE } from '@bosun/contracts';
import type { AgentRuntime } from '../ports.ts';

/**
 * `InvokeAgentRuntime` on the tenant environment's agent host. The session id is derived from the run and
 * the step, so a retried task reaches the same session. An error status of the container arrives either as
 * the response's `statusCode` or as an exception with the HTTP status in its metadata; both become a status.
 */
export function agentCoreRuntime(client: BedrockAgentCoreClient): AgentRuntime {
  return {
    async invoke(request) {
      try {
        const output = await client.send(
          new InvokeAgentRuntimeCommand({
            agentRuntimeArn: request.runtimeArn,
            runtimeSessionId: request.sessionId,
            contentType: AGENT_INVOCATION_CONTENT_TYPE,
            accept: AGENT_INVOCATION_CONTENT_TYPE,
            payload: new TextEncoder().encode(request.payload),
            ...(request.traceparent === undefined ? {} : { traceParent: request.traceparent }),
          }),
          { abortSignal: AbortSignal.any([request.signal, AbortSignal.timeout(request.timeoutMs)]) },
        );
        const body = output.response === undefined ? '' : await output.response.transformToString('utf-8');
        return { statusCode: output.statusCode ?? 200, body };
      } catch (error) {
        const status =
          error instanceof Error &&
          '$metadata' in error &&
          typeof error.$metadata === 'object' &&
          error.$metadata !== null
            ? Reflect.get(error.$metadata, 'httpStatusCode')
            : undefined;
        if (typeof status === 'number') return { statusCode: status, body: '' };
        // No status: a time-out or a broken connection. The session may still run; its writes are keyed.
        return { statusCode: 504, body: '' };
      }
    },
  };
}
