import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { McpClient } from '@strands-agents/sdk';
import { describe, expect, it } from 'vitest';
import {
  CONTEXT_TOOL_NAMES,
  type ContextGraph,
  contextMcpUrl,
  parseAgentContextArn,
  signingFetch,
} from '../src/adapters/context-mcp.ts';
import { createFakeMcpServer, type FakeMcpServer } from './support/fake-mcp.ts';
import { agentConfig, createTestHost, VALID_OUTPUT } from './support/harness.ts';

const ARN = 'arn:aws:context:eu-west-1:123456789012:agent-context/ac-0123abcd';
const done = { text: JSON.stringify(VALID_OUTPUT) };

/** A context graph over the fake MCP server, standing in for the SigV4 adapter. */
function fakeGraph(server: FakeMcpServer, opened: string[]): ContextGraph {
  return {
    async open(request) {
      opened.push(`${request.persona}:${request.agentContextArn}`);
      const client = new McpClient({
        transport: new StreamableHTTPClientTransport(new URL('https://context.test.example/mcp'), {
          fetch: server.fetch,
        }),
        disableMcpInstrumentation: true,
      });
      const tools = (await client.listTools()).filter((tool) => CONTEXT_TOOL_NAMES.has(tool.name));
      return { tools, close: () => client.disconnect() };
    },
  };
}

const graphServer = () =>
  createFakeMcpServer(
    [{ name: 'SearchAgentContext' }, { name: 'TraverseAgentContext' }, { name: 'ExecuteSql' }],
    () => ({ text: JSON.stringify({ items: [{ nodeId: 'ont:ReweighFeeRule' }] }) }),
  );

describe('live context', () => {
  it('offers the two context tools under the persona and records a context ref for each query', async () => {
    const server = graphServer();
    const opened: string[] = [];
    const host = createTestHost({
      agent: agentConfig({ liveContext: 'optional' }),
      contextGraph: fakeGraph(server, opened),
      agentContextArn: ARN,
      primary: [{ toolUses: [{ name: 'SearchAgentContext', input: { query: 'reweigh fee rule' } }] }, done],
    });
    const result = await host.run();
    expect(result.stopReason).toBe('completed');
    expect(opened).toEqual([`ops-analyst:${ARN}`]);
    const offered = host.primary.requests[0]?.toolNames ?? [];
    expect(offered).toContain('SearchAgentContext');
    expect(offered).toContain('TraverseAgentContext');
    expect(offered).not.toContain('ExecuteSql');
    expect(result.contextRefs).toEqual([
      {
        query: 'reweigh fee rule',
        resultHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        ontologyVersion: 'hf-ontology@3',
        asOf: '2026-12-13T10:00:00.000Z',
        persona: 'ops-analyst',
      },
    ]);
    // Context queries are not gateway calls.
    expect(result.toolCalls).toEqual([]);
  });

  it('runs on the context pack when the graph is unavailable and live context is optional', async () => {
    const host = createTestHost({ agent: agentConfig({ liveContext: 'optional' }), primary: [done] });
    const result = await host.run();
    expect(result.stopReason).toBe('completed');
    expect(host.primary.requests[0]?.systemPrompt).toContain(
      '<context_pack ontology_version="hf-ontology@3">',
    );
    expect(host.logLines.join('')).toContain('running on the context pack');
  });

  it('fails without a model call when live context is required and unavailable', async () => {
    const host = createTestHost({ agent: agentConfig({ liveContext: 'required' }), primary: [done] });
    const result = await host.run();
    expect(result.stopReason).toBe('error');
    expect(result.error?.code).toBe('upstream_timeout');
    expect(host.primary.requests).toHaveLength(0);
  });

  it('includes the context pack in the system prompt even without live context', async () => {
    const host = createTestHost({ primary: [done] });
    await host.run();
    expect(host.primary.requests[0]?.systemPrompt).toContain('Verified gross mass of a container.');
  });
});

describe('the AWS Context adapter', () => {
  it('parses an agent context ARN and fills the configured endpoint template', () => {
    const arn = parseAgentContextArn(ARN);
    expect(arn).toEqual({
      partition: 'aws',
      region: 'eu-west-1',
      accountId: '123456789012',
      agentContextId: 'ac-0123abcd',
    });
    expect(contextMcpUrl('https://context.{region}.api.aws/mcp/{agentContextId}', arn).href).toBe(
      'https://context.eu-west-1.api.aws/mcp/ac-0123abcd',
    );
    expect(() => parseAgentContextArn('arn:aws:s3:::bucket')).toThrow();
  });

  it('signs each request with SigV4 for the context service under the given credentials', async () => {
    const seen: Record<string, string>[] = [];
    const fetchImpl = signingFetch(
      async () => ({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret', sessionToken: 'session-token' }),
      'eu-west-1',
      'context',
      async (_url, init) => {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, name) => {
          headers[name] = value;
        });
        seen.push(headers);
        return new Response('{}', { status: 200 });
      },
    );
    await fetchImpl('https://context.eu-west-1.api.aws/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    });
    const headers = seen[0] ?? {};
    expect(headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/context\/aws4_request, SignedHeaders=.*host.*, Signature=[0-9a-f]{64}$/,
    );
    expect(headers['x-amz-security-token']).toBe('session-token');
    expect(headers['x-amz-date']).toMatch(/^\d{8}T\d{6}Z$/);
    expect(headers.host).toBeUndefined();
    await expect(
      fetchImpl('https://context.eu-west-1.api.aws/mcp', { method: 'POST', body: new Blob(['x']) }),
    ).rejects.toThrow(/must be a string/);
  });
});
