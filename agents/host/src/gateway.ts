import { type McpToolName, PlatformError } from '@bosun/contracts';
import { filterAllowedTools } from '@bosun/core';
import { type FetchLike, SdkHttpError, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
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
  /**
   * Bounds the open. When it aborts before the session is returned, the open fails and the transport is closed,
   * also if the server answers later. Once the session is returned the caller owns it and closes it.
   */
  readonly signal: AbortSignal;
}

export interface ToolSession {
  /** Only the allowed tools the server listed. */
  readonly tools: readonly Tool[];
  close(): Promise<void>;
}

export async function openGatewaySession(options: GatewaySessionOptions): Promise<ToolSession> {
  const { signal } = options;
  if (signal.aborted) throw cancelled(signal);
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
  let closing: Promise<void> | undefined;
  const closeOnce = (): Promise<void> => {
    closing ??= client.disconnect().catch(() => undefined);
    return closing;
  };
  // The SDK's listTools takes no signal. Closing the client on abort ends the transport's requests in flight,
  // and the race below stops the wait even if a request ignores that.
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      void closeOnce();
      reject(cancelled(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => undefined);
  try {
    // Listed once, here: the tools are passed to the agent as a fixed list, so a server-side change of the
    // list during the session cannot add a tool.
    const listed = await Promise.race([client.listTools(), aborted]);
    // A listing that finished in the same turn as the abort is still too late: nobody will close the session.
    if (signal.aborted) throw cancelled(signal);
    return {
      tools: filterAllowedTools(listed, { tools: [...options.allowed] }),
      close: closeOnce,
    };
  } catch (error) {
    await closeOnce();
    throw error;
  } finally {
    // After a successful open the caller owns the session: a later abort of the open signal must not close it.
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * True when the gateway refused the session's policy session: HTTP 409, which the policy engine answers after
 * a change of a temporal policy (§6.6, §10.3). The interceptor never answers 409, so nothing was sent. The
 * session's headers are fixed, so only the executor can go on, with a run context of the next generation.
 */
export function isPolicySessionInvalidated(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    if (current instanceof SdkHttpError && current.status === 409) return true;
    current = current.cause;
  }
  return false;
}

function cancelled(signal: AbortSignal): PlatformError {
  return new PlatformError('upstream_timeout', 'The gateway session was cancelled before it opened.', {
    cause: signal.reason,
  });
}
