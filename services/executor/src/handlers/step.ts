import { STEP_ERRORS } from '@bosun/contracts';
import { StepError } from '@bosun/core';
import { loadExecutorConfig } from '../config.ts';
import { runTask, type TaskResult } from '../dispatch.ts';
import { createLogger } from '../logger.ts';
import type { ExecutorDeps } from '../ports.ts';
import { createExecutorDeps } from '../runtime.ts';

/**
 * The Step Functions task handler, invoked through the `live` alias with the task input as the payload.
 * Whatever goes wrong surfaces as a `StepError`, whose `name` is the error Step Functions matches.
 */

/** Left to the function after the task's own deadline, to report the failure instead of being cut off. */
const RETURN_MARGIN_MS = 3000;

let deps: ExecutorDeps | undefined;

export interface LambdaClock {
  getRemainingTimeInMillis(): number;
}

export async function handler(event: unknown, context?: LambdaClock): Promise<TaskResult> {
  try {
    deps ??= createExecutorDeps(loadExecutorConfig());
  } catch {
    createLogger({ level: 'error', service: 'executor' }).error('executor not configured');
    throw new StepError(STEP_ERRORS.fatal, 'internal: the executor is not configured');
  }
  const remaining = context?.getRemainingTimeInMillis() ?? 300_000;
  // The calls below take this signal, so a task that runs out of time stops its calls itself; a write cut
  // off this way is reported as an open outcome, never as failed.
  const signal = AbortSignal.timeout(Math.max(1000, remaining - RETURN_MARGIN_MS));
  return runTask(deps, event, signal);
}
