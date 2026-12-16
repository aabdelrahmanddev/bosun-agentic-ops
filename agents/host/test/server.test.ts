import { AgentInvocationResultSchema } from '@bosun/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server.ts';
import { createTestHost, VALID_OUTPUT } from './support/harness.ts';

let running: HostServer | undefined;

afterEach(async () => {
  await running?.shutdown(100);
  running = undefined;
});

async function listen(
  host = createTestHost(),
): Promise<{ base: string; host: ReturnType<typeof createTestHost> }> {
  running = createHostServer(host.deps);
  const server = running.server;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address');
  return { base: `http://127.0.0.1:${address.port}`, host };
}

describe('the AgentCore Runtime service contract', () => {
  it('answers GET /ping with Healthy', async () => {
    const { base } = await listen();
    const response = await fetch(`${base}/ping`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ status: 'Healthy' });
  });

  it('runs an invocation and answers with a result that passes the result schema', async () => {
    const { base, host } = await listen();
    const { token } = await host.runContext();
    const response = await fetch(`${base}/invocations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-amzn-bedrock-agentcore-runtime-session-id': 'session-abc',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      },
      body: JSON.stringify(host.request(token)),
    });
    expect(response.status).toBe(200);
    const result = AgentInvocationResultSchema.parse(await response.json());
    expect(result.stopReason).toBe('completed');
    expect(result.output).toEqual(VALID_OUTPUT);
    expect(result.usage).toEqual([
      expect.objectContaining({
        modelId: host.primary.getConfig().modelId,
        fallback: false,
        inputTokens: 100,
      }),
    ]);
  });

  it('refuses a body that is not JSON with 400', async () => {
    const { base } = await listen();
    const response = await fetch(`${base}/invocations`, { method: 'POST', body: '{not json' });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'validation' } });
  });

  it('refuses a body of the wrong shape with 400, before verifying anything', async () => {
    const { base, host } = await listen();
    const response = await fetch(`${base}/invocations`, {
      method: 'POST',
      body: JSON.stringify({ v: 1, runContext: 'x', unexpected: true }),
    });
    expect(response.status).toBe(400);
    expect(host.counters.bundleReads).toBe(0);
  });

  it('answers 404 on any other route', async () => {
    const { base } = await listen();
    expect((await fetch(`${base}/invocations`)).status).toBe(404);
    expect((await fetch(`${base}/admin`, { method: 'POST' })).status).toBe(404);
  });

  it('logs identifiers but never the input, the token or the output', async () => {
    const { base, host } = await listen();
    const { token } = await host.runContext();
    await fetch(`${base}/invocations`, { method: 'POST', body: JSON.stringify(host.request(token)) });
    const logs = host.logLines.join('\n');
    expect(logs).toContain('"runId":"run_01JF4ZK8Q2N7M3X5V9B6C0D1EH"');
    expect(logs).toContain('"traceId":"4bf92f3577b34da6a3ce929d0e0e4736"');
    expect(logs).toContain('"stepId":"investigate"');
    expect(logs).not.toContain('HSE-1042');
    expect(logs).not.toContain(token);
    expect(logs).not.toContain('lane-token-for-tests');
    expect(logs).not.toContain('Weighbridge reading');
  });

  it('finishes running invocations on shutdown and then stops listening', async () => {
    const { base } = await listen();
    const server = running;
    running = undefined;
    await server?.shutdown(100);
    await expect(fetch(`${base}/ping`)).rejects.toThrow();
  });
});
