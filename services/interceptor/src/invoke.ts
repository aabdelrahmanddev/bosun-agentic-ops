import { describeError, withTimeout } from '@bosun/core';
import { ZodError } from 'zod';
import { createLogger } from './logger.ts';
import type { InterceptorDeps, TimeLeft } from './ports.ts';
import type { InterceptorOutput } from './wire.ts';

/**
 * Runs one interceptor invocation under a hard deadline. Whatever happens (no configuration, a store that
 * hangs, an exception) the invocation answers in time, with the fail-closed answer of its interception
 * point (§10.2): the request interceptor lets nothing through, the response interceptor reports a write's
 * outcome as unknown.
 */

/** Left for Lambda to return the answer after the deadline fires. */
const RETURN_MARGIN_MS = 1500;

export interface LambdaClock {
  getRemainingTimeInMillis(): number;
}

export async function runIntercepted(
  event: unknown,
  context: LambdaClock | undefined,
  deps: () => InterceptorDeps,
  logic: (
    deps: InterceptorDeps,
    event: unknown,
    signal: AbortSignal,
    timeLeft: TimeLeft,
  ) => Promise<InterceptorOutput>,
  failClosed: (event: unknown) => InterceptorOutput,
): Promise<InterceptorOutput> {
  let resolved: InterceptorDeps;
  try {
    resolved = deps();
  } catch (error) {
    // Without configuration there is no logger level either; the line still says nothing about the request.
    // Only the names of the invalid settings: a message could quote a configured value.
    createLogger({ level: 'error', service: 'interceptor' }).error('interceptor not configured', {
      settings: error instanceof ZodError ? error.issues.map((issue) => issue.path.join('.')) : [],
    });
    return failClosed(event);
  }
  const remaining = context?.getRemainingTimeInMillis() ?? Number.POSITIVE_INFINITY;
  const timeoutMs = Math.max(1, Math.min(resolved.deadlineMs, remaining - RETURN_MARGIN_MS));
  const started = performance.now();
  const timeLeft: TimeLeft = () => timeoutMs - (performance.now() - started);
  try {
    return await withTimeout((signal) => logic(resolved, event, signal, timeLeft), {
      timeoutMs,
      sleep: resolved.sleep,
      what: 'The interceptor',
    });
  } catch (error) {
    resolved.logger.error('interceptor failed closed', { error: describeError(error).slice(0, 200) });
    return failClosed(event);
  }
}
