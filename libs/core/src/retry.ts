import { PlatformError } from '@bosun/contracts';
import type { Clock, Random, Sleep } from './ports.ts';

/**
 * Retry with exponential backoff and full jitter, and a time-out wrapper (contributing rule 4).
 *
 * Both take their timer, clock and randomness as ports. Wrap only calls that are idempotent: a read, a model
 * call, or a write that goes through the ledger protocol. A write with an unknown outcome is not retried
 * here; `isRetryable` must answer no for it.
 */

export interface BackoffPolicy {
  /** Total attempts, the first included. */
  readonly maxAttempts: number;
  /** Upper bound of the first delay. */
  readonly baseDelayMs: number;
  /** Upper bound of any delay. */
  readonly maxDelayMs: number;
  /** Growth of the bound per attempt. Defaults to 2. */
  readonly factor?: number;
  /** Give up when the next delay would take the whole call past this, measured from the first attempt. */
  readonly maxElapsedMs?: number;
}

export interface RetryOptions extends BackoffPolicy {
  /** Whether a failure may be tried again. It is asked for every failure; unknown failures should answer no. */
  readonly isRetryable: (error: unknown, attempt: number) => boolean;
  readonly sleep: Sleep;
  readonly random: Random;
  readonly clock: Clock;
  readonly signal?: AbortSignal;
  /** Called before each wait, for a log line or a `step.retried` event. */
  readonly onRetry?: (retry: { attempt: number; delayMs: number; error: unknown }) => void;
}

/**
 * The delay before the attempt after `attempt` (1 for the first): a uniformly random time between 0 and the
 * exponential bound. Full jitter spreads the retries of many callers, which a fixed delay would synchronise.
 */
export function backoffDelayMs(policy: BackoffPolicy, attempt: number, random: Random): number {
  const bound = Math.min(policy.maxDelayMs, policy.baseDelayMs * (policy.factor ?? 2) ** (attempt - 1));
  return Math.floor(random() * bound);
}

/** Read through a function, because the flag changes while the caller is suspended in an `await`. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function cancelled(signal: AbortSignal | undefined): PlatformError {
  return new PlatformError('upstream_timeout', 'The call was cancelled.', { cause: signal?.reason });
}

/**
 * Runs `operation` until it succeeds, fails with an error that is not retryable, runs out of attempts or
 * time, or is cancelled. The error of the last attempt is thrown unchanged.
 */
export async function retryWithBackoff<Result>(
  operation: (attempt: number, signal: AbortSignal | undefined) => Promise<Result>,
  options: RetryOptions,
): Promise<Result> {
  if (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 1) {
    throw new PlatformError('validation', 'A retry needs at least one attempt.');
  }
  const { signal } = options;
  const startedAt = options.clock.now().getTime();
  for (let attempt = 1; ; attempt += 1) {
    if (isAborted(signal)) throw cancelled(signal);
    try {
      return await operation(attempt, signal);
    } catch (error) {
      if (attempt >= options.maxAttempts || !options.isRetryable(error, attempt)) throw error;
      const delayMs = backoffDelayMs(options, attempt, options.random);
      const elapsedMs = options.clock.now().getTime() - startedAt;
      if (options.maxElapsedMs !== undefined && elapsedMs + delayMs > options.maxElapsedMs) throw error;
      options.onRetry?.({ attempt, delayMs, error });
      try {
        await options.sleep(delayMs, signal);
      } catch (sleepError) {
        // A sleep port may reject when the signal aborts; anything else is a fault of the port itself.
        if (!isAborted(signal)) throw sleepError;
      }
    }
  }
}

/**
 * Runs `operation` with a deadline. The operation receives a signal that aborts when the time is up or when
 * the caller's signal aborts, and must pass it on to whatever it calls. On a time-out the result is
 * `upstream_timeout` even if the operation ignores the signal.
 */
export async function withTimeout<Result>(
  operation: (signal: AbortSignal) => Promise<Result>,
  options: {
    readonly timeoutMs: number;
    readonly sleep: Sleep;
    readonly signal?: AbortSignal;
    /** What is being waited for, for the error message: "The model call". */
    readonly what?: string;
  },
): Promise<Result> {
  const outer = options.signal;
  if (isAborted(outer)) throw cancelled(outer);
  const controller = new AbortController();
  let onOuterAbort: (() => void) | undefined;

  const interruption = new Promise<never>((_resolve, reject) => {
    if (outer !== undefined) {
      onOuterAbort = () => {
        controller.abort(outer.reason);
        reject(cancelled(outer));
      };
      outer.addEventListener('abort', onOuterAbort, { once: true });
    }
    options.sleep(options.timeoutMs, controller.signal).then(
      () => {
        // The sleep also settles when the controller aborts because the operation finished; that is no time-out.
        if (controller.signal.aborted) return;
        const error = new PlatformError(
          'upstream_timeout',
          `${options.what ?? 'The call'} did not finish within ${options.timeoutMs} ms.`,
        );
        controller.abort(error);
        reject(error);
      },
      () => undefined,
    );
  });

  try {
    return await Promise.race([operation(controller.signal), interruption]);
  } finally {
    if (outer !== undefined && onOuterAbort !== undefined) outer.removeEventListener('abort', onOuterAbort);
    // Stops the timer, and tells an operation that lost the race to stop its work.
    controller.abort();
  }
}
