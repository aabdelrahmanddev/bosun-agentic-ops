import type { McpToolName } from '@bosun/contracts';
import { filterAllowedTools } from '@bosun/core';
import { type FetchLike, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { McpClient, type Tool } from '@strands-agents/sdk';

/**
 * The host's only action surface: the tenant environment's AgentCore Gateway, over MCP (§6.8, §9.3).
 *
 * The headers are fixed when the session opens, before the model runs, so nothing the model writes can change
 * the run context, the step, the policy session or the lane token a call carries. The gateway and its
 * interceptor decide every call; the host only narrows what the model is shown.
 */

export interface GatewaySessionOptions {
  readonly url: string;
  readonly laneToken: string;
  /** `GATEWAY_HEADERS`: run context, step id, policy session id; plus `traceparent` when known. */
  readonly headers: Readonly<Record<string, string>>;
  /** The tools the model may be shown: the agent's allow-list within the run context's `tools`. */
  readonly allowed: readonly McpToolName[];
  /** Injected in tests; the global fetch otherwise. */
  readonly fetch?: FetchLike;
}

export interface ToolSession {
  /** Only the allowed tools the server listed. */
  readonly tools: readonly Tool[];
  close(): Promise<void>;
}

export async function openGatewaySession(options: GatewaySessionOptions): Promise<ToolSession> {
  const transport = new StreamableHTTPClientTransport(new URL(options.url), {
    requestInit: { headers: { ...options.headers, authorization: `Bearer ${options.laneToken}` } },
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const client = new McpClient({
    transport,
    applicationName: 'bosun-agent-host',
    // The SDK otherwise adds the active trace context to every tool call's *arguments* as `_meta`. The gateway
    // would pass that on as tool input, where it breaks strict input schemas and changes the action hash an
    // approval is bound to on every call. The trace travels as the `traceparent` header instead.
    disableMcpInstrumentation: true,
  });
  try {
    // Listed once, here: the tools are passed to the agent as a fixed list, so a server-side change of the
    // list during the session cannot add a tool.
    const listed = await client.listTools();
    return {
      tools: filterAllowedTools(listed, { tools: [...options.allowed] }),
      close: () => client.disconnect(),
    };
  } catch (error) {
    await client.disconnect().catch(() => undefined);
    throw error;
  }
}
