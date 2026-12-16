import type { FetchLike } from '@modelcontextprotocol/client';

/**
 * An MCP server over Streamable HTTP, as a `fetch` function: enough of the protocol for the SDK's client
 * (initialize, the initialized notification, tools/list, tools/call). It records every request's headers and
 * every tool call, so a test can prove what did and did not reach "the gateway".
 */

export interface FakeTool {
  readonly name: string;
  readonly description?: string;
}

export interface ToolCallResult {
  readonly text: string;
  readonly isError?: boolean;
}

export interface RecordedToolCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly headers: Readonly<Record<string, string>>;
}

export interface FakeMcpServer {
  readonly fetch: FetchLike;
  readonly calls: RecordedToolCall[];
  /** Headers of every HTTP request, in order. */
  readonly requestHeaders: Record<string, string>[];
  readonly methods: string[];
}

type Handler = (name: string, args: Record<string, unknown>) => ToolCallResult;

const jsonHeaders = { 'content-type': 'application/json' };

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}

export function createFakeMcpServer(
  tools: readonly FakeTool[],
  handler: Handler = (name) => ({ text: JSON.stringify({ ok: true, tool: name }) }),
): FakeMcpServer {
  const calls: RecordedToolCall[] = [];
  const requestHeaders: Record<string, string>[] = [];
  const methods: string[] = [];

  const fetchImpl: FetchLike = async (_url, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    requestHeaders.push(headers);
    const method = init?.method ?? 'GET';
    if (method === 'GET') return new Response(null, { status: 405 });
    if (method === 'DELETE') return new Response(null, { status: 200 });

    const body = record(JSON.parse(typeof init?.body === 'string' ? init.body : 'null'));
    const rpcMethod = typeof body.method === 'string' ? body.method : '';
    methods.push(rpcMethod);
    if (body.id === undefined) return new Response(null, { status: 202 });
    const params = record(body.params);
    const reply = (result: unknown) =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), {
        status: 200,
        headers: jsonHeaders,
      });

    switch (rpcMethod) {
      case 'initialize':
        return reply({
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-mcp', version: '1.0.0' },
        });
      case 'tools/list':
        return reply({
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description ?? `The ${tool.name} tool.`,
            inputSchema: { type: 'object', properties: {}, additionalProperties: true },
          })),
        });
      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : '';
        const args = record(params.arguments);
        calls.push({ name, arguments: args, headers });
        const result = handler(name, args);
        return reply({ content: [{ type: 'text', text: result.text }], isError: result.isError === true });
      }
      default:
        return reply({});
    }
  };
  return { fetch: fetchImpl, calls, requestHeaders, methods };
}
