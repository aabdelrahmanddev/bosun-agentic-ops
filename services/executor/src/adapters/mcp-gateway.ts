import { JsonObjectSchema } from '@bosun/contracts';
import {
  Client,
  type FetchLike,
  SdkError,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import type { Gateway, GatewayAnswer } from '../ports.ts';

/**
 * Tool calls over MCP (streamable HTTP) to the tenant environment's gateway. One connection per call: the
 * headers carry a run context signed for this one step attempt, so a connection is never shared between
 * steps, runs or tenants.
 *
 * What comes back is reduced to two cases the governed path understands: an MCP result (success or error
 * result), or no result at all (an HTTP error status, a transport failure, a time-out), whose meaning for a
 * write is "outcome unknown".
 */
export function mcpGateway(options: { readonly fetch?: FetchLike } = {}): Gateway {
  return {
    async callTool(request): Promise<GatewayAnswer> {
      const transport = new StreamableHTTPClientTransport(new URL(request.url), {
        requestInit: { headers: { ...request.headers } },
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      });
      const client = new Client({ name: 'bosun-executor', version: '1' });
      try {
        await client.connect(transport, { signal: request.signal, timeout: request.timeoutMs });
        const result = await client.callTool(
          { name: request.name, arguments: request.arguments },
          { signal: request.signal, timeout: request.timeoutMs },
        );
        const parsed = JsonObjectSchema.safeParse(JSON.parse(JSON.stringify(result)));
        return parsed.success
          ? { kind: 'result', result: parsed.data }
          : { kind: 'transport', timedOut: false };
      } catch (error) {
        if (error instanceof SdkHttpError)
          return { kind: 'transport', status: error.status, timedOut: false };
        const timedOut =
          (error instanceof SdkError && error.code === 'REQUEST_TIMEOUT') ||
          (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'));
        return { kind: 'transport', timedOut };
      } finally {
        await client.close().catch(() => undefined);
      }
    },
  };
}
