import { ERROR_CODES, PlatformError, STEP_ERRORS } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RETRY,
  DEFAULT_TIMEOUT_SECONDS,
  describeError,
  epochSeconds,
  formatMoney,
  fromBase64Url,
  hashJson,
  isoNow,
  isRetryableStepError,
  MAX_STEP_TIMEOUT_SECONDS,
  parseIsoDurationSeconds,
  StepError,
  sha256Hex,
  stepErrorNameForCode,
  THROTTLE_RETRY,
  toBase64Url,
  toStepError,
  utf8Bytes,
  utf8Text,
} from '../src/index.ts';
import { FakeClock } from './support/fakes.ts';

describe('hashing', () => {
  it('computes SHA-256 as lower-case hex', () => {
    // The published test vectors for the empty string and "abc".
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('hashes a JSON value by its canonical form: key order does not matter, content does', () => {
    expect(hashJson({ a: 1, b: [1, { c: 2, d: 3 }] })).toBe(hashJson({ b: [1, { d: 3, c: 2 }], a: 1 }));
    expect(hashJson({ a: 1 })).not.toBe(hashJson({ a: 2 }));
    expect(hashJson([1, 2])).not.toBe(hashJson([2, 1]));
    expect(hashJson({ a: '1' })).not.toBe(hashJson({ a: 1 }));
  });

  it('round-trips bytes through base64url without padding, and text through UTF-8', () => {
    const bytes = Uint8Array.from([0, 250, 251, 252, 253, 254, 255, 62, 63]);
    const encoded = toBase64Url(bytes);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(fromBase64Url(encoded)).toEqual(bytes);
    expect(utf8Text(utf8Bytes('Gebühr €180 \u{1F6A2}'))).toBe('Gebühr €180 \u{1F6A2}');
  });

  it('refuses bytes that are not UTF-8 instead of replacing them', () => {
    expect(() => utf8Text(Uint8Array.from([0xff, 0xfe, 0x41]))).toThrowError();
  });
});

describe('parseIsoDurationSeconds', () => {
  it.each([
    ['PT60S', 60],
    ['PT4H', 14_400],
    ['PT72H', 259_200],
    ['P1D', 86_400],
    ['P1W', 604_800],
    ['PT1H30M', 5400],
    ['P1DT2H', 93_600],
    ['PT0S', 0],
  ])('reads %s as %i seconds', (text, seconds) => {
    expect(parseIsoDurationSeconds(text)).toBe(seconds);
  });

  it.each(['P1Y', 'P1M', 'PT1.5S', '', 'P', 'PT', '60', 'PT-5S', 'pt60s', ' PT60S', 'PT60S '])(
    'refuses %j: months and years have no fixed length, and nothing is guessed',
    (text) => {
      expect(() => parseIsoDurationSeconds(text)).toThrowError(PlatformError);
    },
  );
});

describe('formatMoney', () => {
  it('writes minor units with the decimals of the currency, without a float', () => {
    expect(formatMoney({ amountMinor: 18_000, currency: 'EUR' })).toBe('180.00 EUR');
    expect(formatMoney({ amountMinor: 5, currency: 'EUR' })).toBe('0.05 EUR');
    expect(formatMoney({ amountMinor: 0, currency: 'USD' })).toBe('0.00 USD');
    expect(formatMoney({ amountMinor: -1234, currency: 'USD' })).toBe('-12.34 USD');
    expect(formatMoney({ amountMinor: 1800, currency: 'JPY' })).toBe('1800 JPY');
    expect(formatMoney({ amountMinor: 12_345, currency: 'KWD' })).toBe('12.345 KWD');
    expect(formatMoney({ amountMinor: 9_007_199_254_740_991, currency: 'EUR' })).toBe(
      '90071992547409.91 EUR',
    );
  });

  it('refuses an amount that is not a whole number of minor units', () => {
    expect(() => formatMoney({ amountMinor: 180.5, currency: 'EUR' })).toThrowError(/whole number/);
    expect(() => formatMoney({ amountMinor: Number.NaN, currency: 'EUR' })).toThrowError(/whole number/);
  });
});

describe('ports', () => {
  it('reads time only from the clock it is given', () => {
    const clock = new FakeClock('2026-12-13T10:15:00.900Z');
    expect(epochSeconds(clock)).toBe(1_797_156_900);
    expect(isoNow(clock)).toBe('2026-12-13T10:15:00.900Z');
    clock.advanceSeconds(61);
    expect(epochSeconds(clock)).toBe(1_797_156_961);
  });
});

describe('step errors', () => {
  it('maps every platform error code to the name the state machine matches', () => {
    const names = new Set<string>(Object.values(STEP_ERRORS));
    for (const code of ERROR_CODES) expect(names.has(stepErrorNameForCode(code)), code).toBe(true);
  });

  it('retries only what is known to have had no effect', () => {
    expect(stepErrorNameForCode('tool_failed')).toBe('Bosun.Retryable');
    expect(stepErrorNameForCode('upstream_timeout')).toBe('Bosun.Retryable');
    // The engine refused the policy session before the target: nothing happened.
    expect(stepErrorNameForCode('policy_session_invalidated')).toBe('Bosun.Retryable');
    expect(stepErrorNameForCode('reconcile_required')).toBe('Bosun.ReconcilePending');
    expect(stepErrorNameForCode('rate_limited')).toBe('Bosun.Throttled');
    expect(stepErrorNameForCode('tool_outcome_unknown')).toBe('Bosun.OutcomeUnknown');
    expect(stepErrorNameForCode('policy_denied')).toBe('Bosun.PolicyDenied');
    expect(stepErrorNameForCode('budget_exceeded')).toBe('Bosun.BudgetExceeded');
    expect(stepErrorNameForCode('deadline_exceeded')).toBe('Bosun.DeadlineExceeded');
    for (const code of [
      'validation',
      'forbidden',
      'idempotency_conflict',
      'isolation_violation',
      'internal',
    ] as const) {
      expect(stepErrorNameForCode(code)).toBe('Bosun.Fatal');
    }
    const retried = ERROR_CODES.filter((code) => isRetryableStepError(stepErrorNameForCode(code)));
    expect([...retried].sort()).toEqual([
      'policy_session_invalidated',
      'rate_limited',
      'reconcile_required',
      'tool_failed',
      'upstream_timeout',
    ]);
    expect(isRetryableStepError(STEP_ERRORS.outcomeUnknown)).toBe(false);
    expect(isRetryableStepError('States.TaskFailed')).toBe(false);
  });

  it('turns anything thrown into a step error, and an unrecognised failure into a fatal one', () => {
    const denied = toStepError(new PlatformError('policy_denied', 'The policy forbids it.'));
    expect(denied).toBeInstanceOf(StepError);
    expect(denied.name).toBe('Bosun.PolicyDenied');
    expect(denied.message).toBe('policy_denied: The policy forbids it.');
    const already = new StepError(STEP_ERRORS.approvalRejected, 'rejected');
    expect(toStepError(already)).toBe(already);
    for (const thrown of [
      new Error('secret payload in a message'),
      new TypeError('x'),
      'text',
      undefined,
      { code: 'tool_failed' },
    ]) {
      const error = toStepError(thrown);
      expect(error.name).toBe('Bosun.Fatal');
      // The message of an unexpected error may quote a payload, so it is not passed on.
      expect(error.message).toBe('internal: unexpected error');
      expect(error.cause).toBe(thrown);
    }
  });

  it('describes anything thrown without assuming it is an Error', () => {
    expect(describeError(new Error('boom'))).toBe('boom');
    expect(describeError('plain')).toBe('plain');
    expect(describeError({ message: 'not an error' })).toBe('unknown error');
    expect(describeError(undefined)).toBe('unknown error');
  });
});

describe('defaults', () => {
  it('keeps every default time-out inside what one step may take, and every retry bounded', () => {
    for (const seconds of Object.values(DEFAULT_TIMEOUT_SECONDS)) {
      expect(seconds).toBeGreaterThan(0);
      expect(seconds).toBeLessThanOrEqual(MAX_STEP_TIMEOUT_SECONDS);
    }
    for (const retry of [DEFAULT_RETRY, THROTTLE_RETRY]) {
      expect(retry.maxAttempts).toBeGreaterThanOrEqual(1);
      expect(retry.maxAttempts).toBeLessThanOrEqual(10);
    }
  });
});
