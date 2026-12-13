import { setTimeout as delay } from 'node:timers/promises';
import { buildInputMessage, unfence } from '@bosun/core';
import { describe, expect, it } from 'vitest';
import { loadHostConfig } from '../src/config.ts';
import { createAgentContextArnSource } from '../src/context-arn.ts';
import { createLaneTokenProvider, EXPIRY_MARGIN_SECONDS, LaneTokenLifetimeError } from '../src/lane-token.ts';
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

  /** A provider whose endpoint issues `token-1`, `token-2`, ... valid for `lifetimeSeconds`. */
  function issuingProvider(lifetimeSeconds: number, onRequest: (clock: TestClock) => void = () => undefined) {
    const clock = new TestClock();
    let issued = 0;
    const { seen, fetchImpl } = recordingFetch(() => {
      issued += 1;
      onRequest(clock);
      return Response.json({
        access_token: `token-${issued}`,
        expires_in: lifetimeSeconds,
        token_type: 'Bearer',
      });
    });
    const provider = createLaneTokenProvider({
      tokenEndpoint: 'https://lanes.test.example/oauth2/token',
      readSecret: async () => secret,
      fetch: fetchImpl,
      clock,
      sleep: realSleep,
      random: () => 0.5,
    });
    /** The end of a session that starts now and lasts `seconds`. */
    const sessionOf = (seconds: number) => clock.now().getTime() + seconds * 1000;
    return { clock, seen, provider, sessionOf };
  }

  it('asks for the agent lane scope with client credentials and caches the token while it outlasts the session', async () => {
    const { clock, seen, provider, sessionOf } = issuingProvider(900);
    expect(await provider.token(signal(), sessionOf(300))).toBe('token-1');
    expect(await provider.token(signal(), sessionOf(300))).toBe('token-1');
    expect(seen).toHaveLength(1);
    const body = new URLSearchParams(seen[0]?.body);
    expect(body.get('grant_type')).toBe('client_credentials');
    expect(body.get('scope')).toBe('bosun-gateway/lane.agent');
    expect(seen[0]?.headers.authorization).toBe(`Basic ${Buffer.from('client-1:shh').toString('base64')}`);

    // The last moment token-1 still covers a 300 s session and its margin...
    clock.advance((900 - 300 - EXPIRY_MARGIN_SECONDS) * 1000);
    expect(await provider.token(signal(), sessionOf(300))).toBe('token-1');
    // ...and one millisecond later it would not.
    clock.advance(1);
    expect(await provider.token(signal(), sessionOf(300))).toBe('token-2');
    expect(seen).toHaveLength(2);
  });

  it('does not hand a token with 121 s left to a session of 300 s', async () => {
    const { clock, provider, sessionOf } = issuingProvider(900);
    expect(await provider.token(signal(), sessionOf(60))).toBe('token-1');
    clock.advance((900 - 121) * 1000);
    // Still good for a short session...
    expect(await provider.token(signal(), sessionOf(30))).toBe('token-1');
    // ...but a step of 300 s would outlive it, so a fresh token is fetched for that session.
    expect(await provider.token(signal(), sessionOf(300))).toBe('token-2');
  });

  it('fails closed when even a fresh token would expire before the session ends', async () => {
    const { seen, provider, sessionOf } = issuingProvider(900);
    const failure = provider.token(signal(), sessionOf(900));
    await expect(failure).rejects.toBeInstanceOf(LaneTokenLifetimeError);
    await expect(failure).rejects.toMatchObject({
      code: 'internal',
      lifetimeSeconds: 900,
      neededSeconds: 900 + EXPIRY_MARGIN_SECONDS,
    });
    // The fresh token is kept for sessions it does cover: no second request.
    expect(await provider.token(signal(), sessionOf(600))).toBe('token-1');
    expect(seen).toHaveLength(1);
  });

  it('counts the lifetime from before the request, so a slow answer does not stretch it', async () => {
    // The endpoint takes 10 s to answer; the session end is fixed before the request is sent.
    const slow = (clock: TestClock) => clock.advance(10_000);
    const covered = issuingProvider(900, slow);
    expect(await covered.provider.token(signal(), covered.sessionOf(900 - EXPIRY_MARGIN_SECONDS))).toBe(
      'token-1',
    );
    // Counted from the answer, the token would seem to cover this session too.
    const uncovered = issuingProvider(900, slow);
    await expect(
      uncovered.provider.token(signal(), uncovered.sessionOf(900 - EXPIRY_MARGIN_SECONDS + 1)),
    ).rejects.toBeInstanceOf(LaneTokenLifetimeError);
  });

  it('refuses to issue a token for a session without a valid end', async () => {
    const { seen, provider } = issuingProvider(900);
    await expect(provider.token(signal(), Number.NaN)).rejects.toThrow(/valid session end/);
    expect(seen).toHaveLength(0);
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
    const sessionEnd = deps.clock.now().getTime() + 300_000;
    await expect(
      createLaneTokenProvider({ ...deps, readSecret: async () => secret }).token(signal(), sessionEnd),
    ).rejects.toThrow(/answered 401/);
    expect(seen).toHaveLength(1);
    await expect(
      createLaneTokenProvider({ ...deps, readSecret: async () => 'not json' }).token(signal(), sessionEnd),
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
