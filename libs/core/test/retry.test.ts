import { PlatformError } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import {
  type BackoffPolicy,
  backoffDelayMs,
  retryWithBackoff,
  type Sleep,
  withTimeout,
} from '../src/index.ts';
import { FakeClock, recordingSleep, seededRandom } from './support/fakes.ts';

const POLICY: BackoffPolicy = { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 1000 };

const transient = () => new PlatformError('tool_failed', 'try again');
const isTransient = (error: unknown) => error instanceof PlatformError && error.code === 'tool_failed';

/** An operation that fails `failures` times and then answers, and counts its calls. */
function flaky(failures: number, error: () => unknown = transient) {
  const state = { calls: 0 };
  const operation = (): Promise<string> => {
    state.calls += 1;
    return state.calls <= failures ? Promise.reject(error()) : Promise.resolve(`answer after ${state.calls}`);
  };
  return { state, operation };
}

function ports(seed = 7) {
  const clock = new FakeClock();
  const { sleep, waits } = recordingSleep(clock);
  return { clock, sleep, waits, random: seededRandom(seed) };
}

/** A sleep that settles only when the test says so, or rejects when its signal aborts. */
function manualSleep() {
  const pending: { milliseconds: number; finish: () => void }[] = [];
  const sleep: Sleep = (milliseconds, signal) =>
    new Promise<void>((resolve, reject) => {
      pending.push({ milliseconds, finish: resolve });
      signal?.addEventListener('abort', () => reject(new Error('sleep aborted')), { once: true });
    });
  return { sleep, pending };
}

describe('backoffDelayMs', () => {
  it('draws from zero up to an exponential bound that is capped: full jitter', () => {
    expect(backoffDelayMs(POLICY, 1, () => 0)).toBe(0);
    expect(backoffDelayMs(POLICY, 1, () => 0.999999)).toBe(99);
    expect(backoffDelayMs(POLICY, 2, () => 0.5)).toBe(100);
    expect(backoffDelayMs(POLICY, 3, () => 0.5)).toBe(200);
    expect(backoffDelayMs(POLICY, 4, () => 0.5)).toBe(400);
    expect(backoffDelayMs(POLICY, 5, () => 0.5)).toBe(500);
    expect(backoffDelayMs(POLICY, 30, () => 0.999999)).toBe(999);
    expect(backoffDelayMs({ ...POLICY, factor: 3 }, 3, () => 0.5)).toBe(450);
  });

  it('stays inside the bound for every draw and uses the whole range', () => {
    const random = seededRandom(42);
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const bound = Math.min(POLICY.maxDelayMs, POLICY.baseDelayMs * 2 ** (attempt - 1));
      const draws = Array.from({ length: 400 }, () => backoffDelayMs(POLICY, attempt, random));
      expect(Math.min(...draws)).toBeGreaterThanOrEqual(0);
      expect(Math.max(...draws)).toBeLessThan(bound);
      // Not "equal jitter": some draws fall in the lower half.
      expect(draws.some((delay) => delay < bound / 4)).toBe(true);
      expect(draws.some((delay) => delay > (bound * 3) / 4)).toBe(true);
    }
  });
});

describe('retryWithBackoff', () => {
  it('returns the first success without waiting', async () => {
    const { state, operation } = flaky(0);
    const { waits, ...rest } = ports();
    await expect(retryWithBackoff(operation, { ...POLICY, ...rest, isRetryable: isTransient })).resolves.toBe(
      'answer after 1',
    );
    expect(state.calls).toBe(1);
    expect(waits).toEqual([]);
  });

  it('retries a retryable failure with growing, jittered waits and reports each retry', async () => {
    const { state, operation } = flaky(3);
    const { waits, ...rest } = ports();
    const retries: { attempt: number; delayMs: number }[] = [];
    const result = await retryWithBackoff(operation, {
      ...POLICY,
      ...rest,
      isRetryable: isTransient,
      onRetry: ({ attempt, delayMs }) => retries.push({ attempt, delayMs }),
    });
    expect(result).toBe('answer after 4');
    expect(state.calls).toBe(4);
    expect(waits).toHaveLength(3);
    expect(retries.map((retry) => retry.attempt)).toEqual([1, 2, 3]);
    expect(retries.map((retry) => retry.delayMs)).toEqual(waits);
    waits.forEach((wait, index) => {
      expect(wait).toBeLessThan(100 * 2 ** index);
    });
  });

  it('passes the attempt number to the operation', async () => {
    const seen: number[] = [];
    await retryWithBackoff(
      (attempt) => {
        seen.push(attempt);
        return attempt < 3 ? Promise.reject(transient()) : Promise.resolve(attempt);
      },
      { ...POLICY, ...ports(), isRetryable: isTransient },
    );
    expect(seen).toEqual([1, 2, 3]);
  });

  it("gives up after the last attempt and throws that attempt's error unchanged", async () => {
    const errors: unknown[] = [];
    const { state, operation } = flaky(99, () => {
      const error = transient();
      errors.push(error);
      return error;
    });
    const { waits, ...rest } = ports();
    const outcome = retryWithBackoff(operation, {
      ...POLICY,
      ...rest,
      maxAttempts: 3,
      isRetryable: isTransient,
    });
    const thrown = await outcome.catch((error: unknown) => error);
    expect(errors).toHaveLength(3);
    expect(thrown).toBe(errors[2]);
    expect(state.calls).toBe(3);
    expect(waits).toHaveLength(2);
  });

  it('never retries an error the predicate does not allow: an unknown outcome is thrown at once', async () => {
    const unknown = new PlatformError('tool_outcome_unknown', 'the write may have landed');
    const { state, operation } = flaky(99, () => unknown);
    const { waits, ...rest } = ports();
    await expect(retryWithBackoff(operation, { ...POLICY, ...rest, isRetryable: isTransient })).rejects.toBe(
      unknown,
    );
    expect(state.calls).toBe(1);
    expect(waits).toEqual([]);
  });

  it('asks the predicate for every failure, with the attempt', async () => {
    const asked: number[] = [];
    const { operation } = flaky(2);
    await retryWithBackoff(operation, {
      ...POLICY,
      ...ports(),
      isRetryable: (_error, attempt) => {
        asked.push(attempt);
        return true;
      },
    });
    expect(asked).toEqual([1, 2]);
  });

  it('stops when the next wait would pass the time allowed, measured on the injected clock', async () => {
    const { state, operation } = flaky(99);
    const { waits, clock, sleep } = ports();
    const outcome = retryWithBackoff(operation, {
      maxAttempts: 50,
      baseDelayMs: 1000,
      maxDelayMs: 1000,
      factor: 1,
      maxElapsedMs: 2500,
      isRetryable: isTransient,
      sleep,
      clock,
      // Every wait is 999 ms: two fit into 2500 ms, the third would not.
      random: () => 0.9999,
    });
    await expect(outcome).rejects.toMatchObject({ code: 'tool_failed' });
    expect(waits).toEqual([999, 999]);
    expect(state.calls).toBe(3);
  });

  it('does not start when the signal is already aborted', async () => {
    const { state, operation } = flaky(0);
    const controller = new AbortController();
    controller.abort(new Error('shutting down'));
    const outcome = retryWithBackoff(operation, {
      ...POLICY,
      ...ports(),
      isRetryable: isTransient,
      signal: controller.signal,
    });
    await expect(outcome).rejects.toMatchObject({
      code: 'upstream_timeout',
      message: 'The call was cancelled.',
    });
    expect(state.calls).toBe(0);
  });

  it('stops between attempts when the signal aborts during a wait', async () => {
    const { state, operation } = flaky(99);
    const controller = new AbortController();
    const { sleep, pending } = manualSleep();
    const outcome = retryWithBackoff(operation, {
      ...POLICY,
      clock: new FakeClock(),
      random: () => 0.5,
      sleep,
      isRetryable: isTransient,
      signal: controller.signal,
    });
    const settled = outcome.then(
      () => 'resolved',
      (error: unknown) => error,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(pending).toHaveLength(1);
    controller.abort();
    expect(await settled).toMatchObject({ code: 'upstream_timeout' });
    expect(state.calls).toBe(1);
  });

  it('stops when a sleep that ignores the signal returns after an abort', async () => {
    const { state, operation } = flaky(99);
    const controller = new AbortController();
    const outcome = retryWithBackoff(operation, {
      ...POLICY,
      clock: new FakeClock(),
      random: () => 0.5,
      sleep: () => {
        controller.abort();
        return Promise.resolve();
      },
      isRetryable: isTransient,
      signal: controller.signal,
    });
    await expect(outcome).rejects.toMatchObject({ code: 'upstream_timeout' });
    expect(state.calls).toBe(1);
  });

  it('passes on a failure of the sleep port itself', async () => {
    const broken = new Error('timer broke');
    const outcome = retryWithBackoff(flaky(99).operation, {
      ...POLICY,
      clock: new FakeClock(),
      random: () => 0.5,
      sleep: () => Promise.reject(broken),
      isRetryable: isTransient,
    });
    await expect(outcome).rejects.toBe(broken);
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses %d attempts', async (maxAttempts) => {
    const { state, operation } = flaky(0);
    const outcome = retryWithBackoff(operation, {
      ...POLICY,
      ...ports(),
      maxAttempts,
      isRetryable: isTransient,
    });
    await expect(outcome).rejects.toMatchObject({ code: 'validation' });
    expect(state.calls).toBe(0);
  });
});

describe('withTimeout', () => {
  it('returns the result and stops the timer when the operation finishes in time', async () => {
    const { sleep, pending } = manualSleep();
    let timerSignal: AbortSignal | undefined;
    const watching: Sleep = (milliseconds, signal) => {
      timerSignal = signal;
      return sleep(milliseconds, signal);
    };
    await expect(
      withTimeout(() => Promise.resolve('done'), { timeoutMs: 500, sleep: watching }),
    ).resolves.toBe('done');
    expect(pending.map((entry) => entry.milliseconds)).toEqual([500]);
    expect(timerSignal?.aborted).toBe(true);
  });

  it('fails with upstream_timeout when the time is up, and tells the operation to stop', async () => {
    const { sleep, pending } = manualSleep();
    let operationSignal: AbortSignal | undefined;
    const outcome = withTimeout(
      (signal) => {
        operationSignal = signal;
        return new Promise<string>(() => undefined);
      },
      { timeoutMs: 250, sleep, what: 'The model call' },
    );
    const settled = outcome.then(
      () => 'resolved',
      (error: unknown) => error,
    );
    pending[0]?.finish();
    const error = await settled;
    expect(error).toBeInstanceOf(PlatformError);
    expect(error).toMatchObject({
      code: 'upstream_timeout',
      message: 'The model call did not finish within 250 ms.',
    });
    expect(operationSignal?.aborted).toBe(true);
  });

  it('passes on the failure of the operation', async () => {
    const { sleep } = manualSleep();
    const failure = new PlatformError('tool_failed', 'no');
    await expect(withTimeout(() => Promise.reject(failure), { timeoutMs: 500, sleep })).rejects.toBe(failure);
  });

  it("is cancelled by the caller's signal, before or during the call", async () => {
    const { sleep } = manualSleep();
    const before = new AbortController();
    before.abort();
    let started = false;
    const never = withTimeout(
      () => {
        started = true;
        return Promise.resolve('x');
      },
      { timeoutMs: 500, sleep, signal: before.signal },
    );
    await expect(never).rejects.toMatchObject({
      code: 'upstream_timeout',
      message: 'The call was cancelled.',
    });
    expect(started).toBe(false);

    const during = new AbortController();
    let operationSignal: AbortSignal | undefined;
    const outcome = withTimeout(
      (signal) => {
        operationSignal = signal;
        return new Promise<string>(() => undefined);
      },
      { timeoutMs: 500, sleep, signal: during.signal },
    );
    const settled = outcome.then(
      () => 'resolved',
      (error: unknown) => error,
    );
    during.abort(new Error('shutting down'));
    expect(await settled).toMatchObject({ code: 'upstream_timeout', message: 'The call was cancelled.' });
    expect(operationSignal?.aborted).toBe(true);
  });

  it('composes with retryWithBackoff: a timed-out read is retried, and each attempt has its own deadline', async () => {
    const clock = new FakeClock();
    const { sleep: backoffSleep, waits } = recordingSleep(clock);
    let calls = 0;
    const result = await retryWithBackoff(
      () => {
        calls += 1;
        const slow = calls < 3;
        return withTimeout(() => (slow ? new Promise<string>(() => undefined) : Promise.resolve('read')), {
          timeoutMs: 100,
          // The first two attempts time out at once; the third answers before its timer.
          sleep: (_milliseconds, signal) =>
            slow
              ? Promise.resolve()
              : new Promise<void>((_resolve, reject) => {
                  signal?.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
                }),
        });
      },
      {
        ...POLICY,
        clock,
        sleep: backoffSleep,
        random: seededRandom(3),
        isRetryable: (error) => error instanceof PlatformError && error.code === 'upstream_timeout',
      },
    );
    expect(result).toBe('read');
    expect(calls).toBe(3);
    expect(waits).toHaveLength(2);
  });
});
