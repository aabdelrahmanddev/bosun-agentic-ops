import { setTimeout as delay } from 'node:timers/promises';
import { McpToolNameSchema, PlatformError } from '@bosun/contracts';
import type { FetchLike } from '@modelcontextprotocol/client';
import { describe, expect, it, vi } from 'vitest';
import { openGatewaySession } from '../src/gateway.ts';
import { handleInvocation } from '../src/handler.ts';
import { createLaneTokenProvider, EXPIRY_MARGIN_SECONDS } from '../src/lane-token.ts';
import { createFakeMcpServer } from './support/fake-mcp.ts';
import {
  createTestHost,
  GATEWAY_TOOLS,
  RUN_ID,
  STEP_ID,
  TestClock,
  VALID_OUTPUT,
} from './support/harness.ts';

const done = { text: JSON.stringify(VALID_OUTPUT) };

/**
 * A gateway whose `tools/list` answer is held until the test releases it, and which ignores its abort signal
 * meanwhile, as a slow server behind a proxy may. It records the signal of that request: the transport aborts it
 * when it is closed.
 */
function stallingGateway(onList: () => void = () => undefined) {
  const server = createFakeMcpServer(GATEWAY_TOOLS);
  const listSignals: AbortSignal[] = [];
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetch: FetchLike = async (url, init) => {
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    if (typeof body === 'object' && body !== null && 'method' in body && body.method === 'tools/list') {
      if (init?.signal) listSignals.push(init.signal);
      onList();
      await released;
    }
    return server.fetch(url, init);
  };
  return { fetch, listSignals, release };
}

const gatewayOptions = {
  url: 'https://gateway.test.example/mcp',
  laneToken: 'lane-token-for-tests',
  headers: {},
  allowed: [McpToolNameSchema.parse('tms___getShipment')],
};

describe('the gateway is the only action surface', () => {
  it('shows the model only the tools on both the allow-list and the signed run context', async () => {
    const host = createTestHost({
      // The gateway lists four tools; the agent allows three; the run context signs two of those.
      signedTools: ['tms___getShipment', 'tms___listContainerEvents'],
      primary: [done],
    });
    await host.run();
    expect(host.primary.requests[0]?.toolNames.toSorted()).toEqual([
      'tms___getShipment',
      'tms___listContainerEvents',
    ]);
  });

  it('shows no shell, file, HTTP or code tool', async () => {
    const host = createTestHost({ primary: [done] });
    await host.run();
    const names = host.primary.requests[0]?.toolNames ?? [];
    expect(names.every((name) => name.startsWith('tms___'))).toBe(true);
  });

  it('refuses a tool outside the list locally: the gateway never receives it', async () => {
    const host = createTestHost({
      primary: [{ toolUses: [{ name: 'tms___cancelShipment', input: { shipmentRef: 'HSE-1042' } }] }, done],
    });
    const result = await host.run();
    expect(result.stopReason).toBe('completed');
    expect(host.gateway.calls).toHaveLength(0);
    // The model is told, and the attempt is not reported as a gateway decision.
    expect(JSON.stringify(host.primary.requests[1]?.messages)).toContain('is not available to this agent');
    expect(result.toolCalls).toEqual([]);
  });

  it('sends allowed calls with the run context, the step, the policy session and the lane token', async () => {
    const host = createTestHost({
      primary: [{ toolUses: [{ name: 'tms___getShipment', input: { shipmentRef: 'HSE-1042' } }] }, done],
    });
    const { token } = await host.runContext();
    const response = await host.invoke(host.request(token));
    expect(response.status).toBe(200);
    expect(host.gateway.calls).toHaveLength(1);
    const call = host.gateway.calls[0];
    expect(call?.name).toBe('tms___getShipment');
    expect(call?.headers).toMatchObject({
      'x-bosun-run-context': token,
      'x-bosun-step-id': STEP_ID,
      'x-amzn-bedrock-agentcore-policy-session-id': RUN_ID,
      authorization: 'Bearer lane-token-for-tests',
    });
    // The SDK's trace injection into tool arguments is off: the arguments are what the model wrote.
    expect(call?.arguments).toEqual({ shipmentRef: 'HSE-1042' });
    expect('stopReason' in response.body && response.body.toolCalls).toEqual([
      expect.objectContaining({ tool: 'tms___getShipment', decision: 'allowed' }),
    ]);
  });

  it('lists the tools once, when the session opens', async () => {
    const host = createTestHost({
      primary: [
        { toolUses: [{ name: 'tms___getShipment', input: {} }] },
        { toolUses: [{ name: 'tms___listContainerEvents', input: {} }] },
        done,
      ],
    });
    await host.run();
    expect(host.gateway.methods.filter((method) => method === 'tools/list')).toHaveLength(1);
  });
});

describe('opening the gateway session honours its signal', () => {
  it('stops waiting and closes the transport when the signal fires during the open', async () => {
    const controller = new AbortController();
    const gateway = stallingGateway(() => controller.abort(new Error('deadline')));
    const opening = openGatewaySession({
      ...gatewayOptions,
      fetch: gateway.fetch,
      signal: controller.signal,
    });
    // The server has not answered, and never will until released: the open fails anyway.
    await expect(opening).rejects.toBeInstanceOf(PlatformError);
    await expect(opening).rejects.toMatchObject({ code: 'upstream_timeout' });
    expect(gateway.listSignals).toHaveLength(1);
    expect(gateway.listSignals[0]?.aborted).toBe(true);
    // The late answer reaches a closed client and opens nothing.
    gateway.release();
    await delay(10);
  });

  it('sends nothing when the signal has already fired', async () => {
    const server = createFakeMcpServer(GATEWAY_TOOLS);
    const controller = new AbortController();
    controller.abort(new Error('deadline'));
    await expect(
      openGatewaySession({ ...gatewayOptions, fetch: server.fetch, signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'upstream_timeout' });
    expect(server.requestHeaders).toHaveLength(0);
  });

  it('leaves a session it returned open when the open signal fires afterwards', async () => {
    const server = createFakeMcpServer(GATEWAY_TOOLS);
    const signals: AbortSignal[] = [];
    const fetch: FetchLike = (url, init) => {
      if (init?.signal) signals.push(init.signal);
      return server.fetch(url, init);
    };
    const controller = new AbortController();
    const session = await openGatewaySession({ ...gatewayOptions, fetch, signal: controller.signal });
    expect(session.tools).toHaveLength(1);
    // `withTimeout` aborts the open signal once the open has finished; the caller owns the session by then.
    controller.abort();
    await delay(10);
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    await session.close();
    expect(signals.at(-1)?.aborted).toBe(true);
  });

  it('closes the session when the invocation is cancelled while the session opens', async () => {
    const caller = new AbortController();
    const gateway = stallingGateway(() => caller.abort(new Error('deadline')));
    const host = createTestHost({ gatewayFetch: gateway.fetch, primary: [done] });
    const { token } = await host.runContext();
    const response = await handleInvocation(
      host.deps,
      host.request(token),
      { traceparent: undefined, sessionId: 'session-1' },
      caller.signal,
    );
    expect(response.status).toBe(200);
    expect('stopReason' in response.body && response.body.stopReason).toBe('error');
    expect('stopReason' in response.body && response.body.error?.code).toBe('upstream_timeout');
    expect(host.primary.requests).toHaveLength(0);
    // Without the signal the open would wait for the server for ever and the transport would stay open.
    await vi.waitFor(() => expect(gateway.listSignals[0]?.aborted).toBe(true));
    gateway.release();
    await delay(10);
  });
});

describe('the lane token a session carries', () => {
  it.each([
    { bound: 'the step time-out', maxInvocationMs: 15 * 60_000, deadlineSeconds: 3600, sessionMs: 300_000 },
    { bound: 'the run deadline', maxInvocationMs: 15 * 60_000, deadlineSeconds: 120, sessionMs: 120_000 },
    { bound: "the host's backstop", maxInvocationMs: 60_000, deadlineSeconds: 3600, sessionMs: 60_000 },
  ])('is asked to stay valid until the session ends at $bound', async (example) => {
    const host = createTestHost({ maxInvocationMs: example.maxInvocationMs, primary: [done] });
    const now = host.clock.now().getTime();
    const { token } = await host.runContext({ deadline: Math.floor(now / 1000) + example.deadlineSeconds });
    const response = await host.invoke(host.request(token));
    expect('stopReason' in response.body && response.body.stopReason).toBe('completed');
    expect(host.laneTokenRequests).toEqual([now + example.sessionMs]);
  });

  /** A host whose real lane token provider gets tokens valid for `lifetimeSeconds`; the step lasts 300 s. */
  function hostWithTokenLifetime(lifetimeSeconds: number) {
    const laneTokens = createLaneTokenProvider({
      tokenEndpoint: 'https://lanes.test.example/oauth2/token',
      readSecret: async () => JSON.stringify({ clientId: 'client-1', clientSecret: 'shh' }),
      fetch: async () =>
        Response.json({
          access_token: 'issued-lane-token',
          expires_in: lifetimeSeconds,
          token_type: 'Bearer',
        }),
      // The same fixed time as the host's own clock.
      clock: new TestClock(),
      sleep: (ms, signal) => delay(ms, undefined, signal === undefined ? {} : { signal }),
      random: () => 0.5,
    });
    return createTestHost({
      laneTokens,
      maxInvocationMs: 15 * 60_000,
      primary: [{ toolUses: [{ name: 'tms___getShipment', input: {} }] }, done],
    });
  }

  it('does not open a session whose lane token would expire before the step ends', async () => {
    const host = hostWithTokenLifetime(300);
    const result = await host.run();
    expect(result.stopReason).toBe('error');
    expect(result.error).toEqual({
      code: 'internal',
      message: 'The lane token would expire before the step ends.',
    });
    expect(host.gateway.requestHeaders).toHaveLength(0);
    expect(host.primary.requests).toHaveLength(0);
    const logs = host.logLines.join('');
    expect(logs).toContain('lane token would expire before the session ends');
    expect(logs).toContain('"neededSeconds":360');
    expect(logs).not.toContain('issued-lane-token');
  });

  it('opens the session when the lane token covers the step and its margin', async () => {
    const host = hostWithTokenLifetime(300 + EXPIRY_MARGIN_SECONDS);
    const result = await host.run();
    expect(result.stopReason).toBe('completed');
    expect(host.gateway.calls[0]?.headers.authorization).toBe('Bearer issued-lane-token');
  });
});
