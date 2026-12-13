import { setTimeout as delay } from 'node:timers/promises';
import { buildInputMessage, unfence } from '@bosun/core';
import { describe, expect, it } from 'vitest';
import { loadHostConfig } from '../src/config.ts';
import { createAgentContextArnSource } from '../src/context-arn.ts';
import { createLaneTokenProvider, REFRESH_MARGIN_SECONDS } from '../src/lane-token.ts';
import { parseTraceparent } from '../src/tracing.ts';
import { HOST_ENV, TestClock } from './support/harness.ts';

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function recordingFetch(respond: (seen: Seen) => Response) {
  const seen: Seen[] = [];
  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const entry = { url, headers, body: typeof init.body === 'string' ? init.body : '' };
    seen.push(entry);
    return respond(entry);
  };
  return { seen, fetchImpl };
}

const signal = () => new AbortController().signal;
/** `withTimeout` races the call against this, so it must really wait. */
const realSleep = (ms: number, abort?: AbortSignal) =>
  delay(ms, undefined, abort === undefined ? {} : { signal: abort });

describe('the lane token', () => {
  const secret = JSON.stringify({ clientId: 'client-1', clientSecret: 'shh' });

  it('asks for the agent lane scope with client credentials and caches the token until shortly before expiry', async () => {
    const clock = new TestClock();
    let issued = 0;
    const { seen, fetchImpl } = recordingFetch(() => {
      issued += 1;
      return Response.json({ access_token: `token-${issued}`, expires_in: 900, token_type: 'Bearer' });
    });
    const provider = createLaneTokenProvider({
      tokenEndpoint: 'https://lanes.test.example/oauth2/token',
      readSecret: async () => secret,
      fetch: fetchImpl,
      clock,
      sleep: realSleep,
      random: () => 0.5,
    });
    expect(await provider.token(signal())).toBe('token-1');
    expect(await provider.token(signal())).toBe('token-1');
    const body = new URLSearchParams(seen[0]?.body);
    expect(body.get('grant_type')).toBe('client_credentials');
    expect(body.get('scope')).toBe('bosun-gateway/lane.agent');
    expect(seen[0]?.headers.authorization).toBe(`Basic ${Buffer.from('client-1:shh').toString('base64')}`);

    clock.advance((900 - REFRESH_MARGIN_SECONDS) * 1000);
    expect(await provider.token(signal())).toBe('token-2');
  });

  it('does not retry a refused client and fails on a malformed secret', async () => {
    const { seen, fetchImpl } = recordingFetch(
      () => new Response('{"error":"invalid_client"}', { status: 401 }),
    );
    const deps = {
      tokenEndpoint: 'https://lanes.test.example/oauth2/token',
      fetch: fetchImpl,
      clock: new TestClock(),
      sleep: realSleep,
      random: () => 0.5,
    };
    await expect(
      createLaneTokenProvider({ ...deps, readSecret: async () => secret }).token(signal()),
    ).rejects.toThrow(/answered 401/);
    expect(seen).toHaveLength(1);
    await expect(
      createLaneTokenProvider({ ...deps, readSecret: async () => 'not json' }).token(signal()),
    ).rejects.toThrow(/not well-formed/);
  });
});

describe('configuration', () => {
  it('parses the environment the infrastructure sets', () => {
    expect(loadHostConfig(HOST_ENV).PORT).toBe(8080);
  });

  it('names a wrong variable without echoing its value', () => {
    expect(() => loadHostConfig({ ...HOST_ENV, GATEWAY_URL: 'super-secret-value' })).toThrow(/GATEWAY_URL/);
    expect(() => loadHostConfig({ ...HOST_ENV, GATEWAY_URL: 'super-secret-value' })).not.toThrow(
      /super-secret/,
    );
  });

  it('wants the guardrail id and version together', () => {
    expect(() => loadHostConfig({ ...HOST_ENV, GUARDRAIL_ID: 'gr-1' })).toThrow();
    expect(
      loadHostConfig({ ...HOST_ENV, GUARDRAIL_ID: 'gr-1', GUARDRAIL_VERSION: '2' }).GUARDRAIL_VERSION,
    ).toBe('2');
  });
});

describe('the agent context ARN', () => {
  it('prefers the environment, else reads the parameter and caches a missing one briefly', async () => {
    let reads = 0;
    let now = 0;
    const source = createAgentContextArnSource({
      fromEnv: undefined,
      readParameter: async () => {
        reads += 1;
        return reads > 1 ? 'arn:aws:context:eu-west-1:123456789012:agent-context/ac-1' : undefined;
      },
      now: () => now,
    });
    expect(await source(signal())).toBeUndefined();
    expect(await source(signal())).toBeUndefined();
    expect(reads).toBe(1);
    now += 61_000;
    expect(await source(signal())).toContain('agent-context/ac-1');
    const fromEnv = createAgentContextArnSource({
      fromEnv: 'arn:x',
      readParameter: async () => 'other',
      now: () => 0,
    });
    expect(await fromEnv(signal())).toBe('arn:x');
  });
});

describe('prompt and tracing helpers', () => {
  it('refuses an input that contains the delimiter nonce', () => {
    expect(() => buildInputMessage({ note: 'abc-nonce-abc' }, 'nonce')).toThrow();
  });

  it('removes a Markdown fence around the output', () => {
    expect(unfence('```json\n{"a":1}\n```')).toBe('{"a":1}');
    expect(unfence('{"a":1}')).toBe('{"a":1}');
  });

  it('accepts only a well-formed version 00 traceparent', () => {
    expect(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toEqual({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: 1,
    });
    expect(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01')).toBeUndefined();
    expect(parseTraceparent('ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toBeUndefined();
    expect(parseTraceparent(undefined)).toBeUndefined();
  });
});
