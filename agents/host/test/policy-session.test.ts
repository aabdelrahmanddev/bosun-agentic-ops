import { GATEWAY_HEADERS, policySessionId, RunIdSchema } from '@bosun/contracts';
import type { FetchLike } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import { createFakeMcpServer } from './support/fake-mcp.ts';
import { createTestHost, GATEWAY_TOOLS, RUN_ID, VALID_OUTPUT } from './support/harness.ts';

/**
 * A change of a temporal policy invalidates the policy session, and the gateway answers HTTP 409 (§6.6, §10.3).
 * The session's headers are fixed, so the host cannot renew it: it ends the session with no further tool or
 * model call and reports `policy_session_invalidated`; the executor renews and invokes it again.
 */

/** The fake gateway, except that it answers 409 for the JSON-RPC methods in `refused`. */
function refusingGateway(refused: ReadonlySet<string>) {
  const server = createFakeMcpServer(GATEWAY_TOOLS);
  const refusedMethods: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const method =
      typeof body === 'object' && body !== null && 'method' in body && typeof body.method === 'string'
        ? body.method
        : '';
    if (refused.has(method)) {
      refusedMethods.push(method);
      return new Response('Policy session invalidated', { status: 409 });
    }
    return server.fetch(url, init);
  };
  return { fetch, refusedMethods, server };
}

describe('a gateway 409 inside an agent session', () => {
  it('ends the session at once: no further tool or model call, and the executor is told to renew', async () => {
    const gateway = refusingGateway(new Set(['tools/call']));
    const host = createTestHost({
      gatewayFetch: gateway.fetch,
      primary: [
        // Two calls in one batch: the first meets the 409, the second must never reach the gateway.
        {
          toolUses: [
            { name: 'tms___getShipment', input: { shipmentRef: 'HSE-1042' } },
            { name: 'tms___listContainerEvents', input: { shipmentRef: 'HSE-1042' } },
          ],
        },
        { text: JSON.stringify(VALID_OUTPUT) },
      ],
    });

    const result = await host.run();
    expect(result.stopReason).toBe('error');
    expect(result.error?.code).toBe('policy_session_invalidated');
    expect(result.output).toBeUndefined();
    expect(gateway.refusedMethods).toEqual(['tools/call']);
    expect(gateway.server.calls).toEqual([]);
    expect(host.primary.requests).toHaveLength(1);
    expect(result.toolCalls).toEqual([
      expect.objectContaining({ tool: 'tms___getShipment', decision: 'denied' }),
    ]);
  });

  it('reports a 409 while the session opens the same way, before any model call', async () => {
    const gateway = refusingGateway(new Set(['tools/list']));
    const host = createTestHost({ gatewayFetch: gateway.fetch });
    const result = await host.run();
    expect(result.stopReason).toBe('error');
    expect(result.error?.code).toBe('policy_session_invalidated');
    expect(gateway.refusedMethods).toEqual(['tools/list']);
    expect(host.primary.requests).toHaveLength(0);
  });

  it('opens the session of the generation its run context carries', async () => {
    const host = createTestHost({
      primary: [
        { toolUses: [{ name: 'tms___getShipment', input: { shipmentRef: 'HSE-1042' } }] },
        { text: JSON.stringify(VALID_OUTPUT) },
      ],
    });
    const { token } = await host.runContext({ gen: 1 });
    const response = await host.invoke(host.request(token));
    expect(response.status).toBe(200);
    expect(host.gateway.calls).toHaveLength(1);
    expect(host.gateway.calls[0]?.headers[GATEWAY_HEADERS.policySessionId]).toBe(
      policySessionId(RunIdSchema.parse(RUN_ID), 1),
    );
  });
});
