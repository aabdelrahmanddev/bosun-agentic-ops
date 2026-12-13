import { ModelError, ModelThrottledError } from '@strands-agents/sdk';
import { describe, expect, it } from 'vitest';
import { isFallbackError } from '../src/model.ts';
import {
  agentConfig,
  createTestHost,
  FALLBACK_MODEL,
  PRIMARY_MODEL,
  VALID_OUTPUT,
} from './support/harness.ts';
import { awsError } from './support/scripted-model.ts';

const done = { text: JSON.stringify(VALID_OUTPUT) };
const withFallback = agentConfig({ fallbackModelId: FALLBACK_MODEL });

describe('the fallback model', () => {
  it('takes over after an outage of the primary, and the usage says so', async () => {
    const host = createTestHost({
      agent: withFallback,
      primary: [{ error: awsError('ServiceUnavailableException', 'server') }],
      fallback: [done],
    });
    const result = await host.run();
    expect(result.stopReason).toBe('completed');
    expect(result.usage).toEqual([expect.objectContaining({ modelId: FALLBACK_MODEL, fallback: true })]);
  });

  it('takes over after throttling that outlasts the retries', async () => {
    const throttled = () => ({ error: new ModelThrottledError('slow down') });
    const host = createTestHost({
      agent: withFallback,
      primary: [throttled(), throttled()],
      fallback: [done],
    });
    const result = await host.run();
    expect(result.stopReason).toBe('completed');
    // Two attempts on the primary (the retry), then the switch.
    expect(host.primary.requests).toHaveLength(2);
    expect(result.usage[0]?.modelId).toBe(FALLBACK_MODEL);
  });

  it('is not used for a malformed request or a refusal of access', async () => {
    for (const error of [
      awsError('ValidationException', 'client'),
      awsError('AccessDeniedException', 'client'),
    ]) {
      const host = createTestHost({ agent: withFallback, primary: [{ error }], fallback: [done] });
      const result = await host.run();
      expect(result.stopReason).toBe('error');
      expect(result.error?.code).toBe('internal');
      expect(host.fallback.requests).toHaveLength(0);
    }
  });

  it('switches at most once, between model calls, and stays switched for the rest of the step', async () => {
    const host = createTestHost({
      agent: withFallback,
      primary: [
        { toolUses: [{ name: 'tms___getShipment', input: {} }] },
        { error: awsError('ModelNotReadyException', 'server') },
      ],
      fallback: [{ text: '{"status":"bad"}' }, done],
    });
    const result = await host.run();
    expect(result.stopReason).toBe('completed');
    // The tool call of the first turn ran once, on the primary's request; the switch came at the next call.
    expect(host.gateway.calls).toHaveLength(1);
    // The repair turn (a second invocation of the loop) went straight to the fallback.
    expect(host.fallback.requests).toHaveLength(2);
    expect(result.usage.map((call) => [call.modelId, call.fallback])).toEqual([
      [PRIMARY_MODEL, false],
      [FALLBACK_MODEL, true],
      [FALLBACK_MODEL, true],
    ]);
  });

  it('reports the outage when no fallback is configured', async () => {
    const host = createTestHost({ primary: [{ error: awsError('ServiceUnavailableException', 'server') }] });
    const result = await host.run();
    expect(result.stopReason).toBe('error');
    expect(result.error?.code).toBe('upstream_timeout');
  });

  it('reports throttling as rate_limited when the fallback is also throttled', async () => {
    const throttled = () => ({ error: new ModelThrottledError('slow down') });
    const host = createTestHost({
      agent: withFallback,
      primary: [throttled(), throttled()],
      fallback: [throttled(), throttled()],
    });
    const result = await host.run();
    expect(result.error?.code).toBe('rate_limited');
  });
});

describe('isFallbackError', () => {
  it('follows the cause chain the SDK wraps provider errors in', () => {
    expect(
      isFallbackError(new ModelError('wrapped', { cause: awsError('InternalServerException', 'server') })),
    ).toBe(true);
    expect(
      isFallbackError(new ModelError('wrapped', { cause: awsError('ValidationException', 'client') })),
    ).toBe(false);
    expect(isFallbackError(new Error('plain'))).toBe(false);
    expect(isFallbackError('a string')).toBe(false);
  });
});
