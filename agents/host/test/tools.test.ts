import { describe, expect, it } from 'vitest';
import { createTestHost, RUN_ID, STEP_ID, VALID_OUTPUT } from './support/harness.ts';

const done = { text: JSON.stringify(VALID_OUTPUT) };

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
