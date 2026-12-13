import { setTimeout as sleepFor } from 'node:timers/promises';
import { isPlatformError } from '@bosun/contracts';
import { retryWithBackoff } from '@bosun/core';

/**
 * Retries for the runner's idempotent calls (reads, a webhook delivery with a fixed delivery id), through
 * the platform's backoff-with-jitter helper. Writes to the platform are never wrapped here: a lost answer to
 * a POST is reported, not repeated.
 */

/** Waits, and settles when the signal aborts: the `Sleep` port of `@bosun/core`. */
export function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return sleepFor(milliseconds, undefined, signal === undefined ? undefined : { signal });
}

const TRANSIENT_STATUS = new Set([429, 502, 503, 504]);
const TRANSIENT_CODES = new Set(['rate_limited', 'upstream_timeout']);

/** A status a server may answer differently a moment later. */
export class HttpStatusError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpStatusError';
    this.status = status;
  }
}

/**
 * Failures worth another attempt: no answer in time, no connection, throttling, a gateway that timed out.
 * A caller's own abort is not one of them.
 */
export function isTransient(error: unknown): boolean {
  if (error instanceof HttpStatusError) return TRANSIENT_STATUS.has(error.status);
  if (isPlatformError(error)) return TRANSIENT_CODES.has(error.code);
  if (error instanceof Error) {
    // `fetch` rejects with a TypeError when the connection fails, and with a TimeoutError from
    // `AbortSignal.timeout`.
    return error.name === 'TimeoutError' || (error.name === 'TypeError' && error.message === 'fetch failed');
  }
  return false;
}

export interface RetryOptions {
  readonly maxAttempts?: number;
  readonly maxElapsedMs?: number;
  readonly signal?: AbortSignal;
}

/** Runs an idempotent operation with up to four attempts and full-jitter backoff (0.5 s, doubling, 8 s cap). */
export function retryIdempotent<Result>(
  operation: (attempt: number, signal: AbortSignal | undefined) => Promise<Result>,
  options: RetryOptions = {},
): Promise<Result> {
  return retryWithBackoff(operation, {
    maxAttempts: options.maxAttempts ?? 4,
    baseDelayMs: 500,
    maxDelayMs: 8_000,
    maxElapsedMs: options.maxElapsedMs ?? 60_000,
    isRetryable: isTransient,
    sleep,
    random: Math.random,
    clock: { now: () => new Date() },
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}
