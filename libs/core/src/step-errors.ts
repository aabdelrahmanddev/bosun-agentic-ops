import { type ErrorCode, isPlatformError, STEP_ERRORS, type StepErrorName } from '@bosun/contracts';

/**
 * The error a step handler throws. Its `name` is what Step Functions matches in `Retry` and `Catch`, so the
 * retry rules of the compiled state machine and the handler agree by construction.
 */
export class StepError extends Error {
  override readonly name: StepErrorName;

  constructor(name: StepErrorName, message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = name;
  }
}

/**
 * How each platform error code ends a step attempt. Only a failure that is known to have had no effect is
 * retryable; a denial, a budget stop or a conflict would fail the same way again; and anything that is not
 * recognised is fatal, because retrying an unknown failure of a write would be a blind retry.
 */
const STEP_ERROR_BY_CODE: Readonly<Record<ErrorCode, StepErrorName>> = {
  validation: STEP_ERRORS.fatal,
  unauthenticated: STEP_ERRORS.fatal,
  forbidden: STEP_ERRORS.fatal,
  not_found: STEP_ERRORS.fatal,
  conflict: STEP_ERRORS.fatal,
  rate_limited: STEP_ERRORS.throttled,
  policy_denied: STEP_ERRORS.policyDenied,
  approval_required: STEP_ERRORS.policyDenied,
  approval_invalid: STEP_ERRORS.policyDenied,
  budget_exceeded: STEP_ERRORS.budgetExceeded,
  deadline_exceeded: STEP_ERRORS.deadlineExceeded,
  idempotency_conflict: STEP_ERRORS.fatal,
  // The next attempt, once the in-flight window has passed, reconciles the entry through the ledger; it
  // does not resend blind. An earlier retry would only find the entry still in flight.
  reconcile_required: STEP_ERRORS.reconcilePending,
  tool_failed: STEP_ERRORS.retryable,
  tool_outcome_unknown: STEP_ERRORS.outcomeUnknown,
  // Nothing was sent, and the executor renews in-step (Fatal at the cap); one that escapes gets a fresh attempt,
  // which re-reads the generation.
  policy_session_invalidated: STEP_ERRORS.retryable,
  upstream_timeout: STEP_ERRORS.retryable,
  compile_error: STEP_ERRORS.fatal,
  isolation_violation: STEP_ERRORS.fatal,
  internal: STEP_ERRORS.fatal,
};

export function stepErrorNameForCode(code: ErrorCode): StepErrorName {
  return STEP_ERROR_BY_CODE[code];
}

/** Turns anything a handler caught into the error to throw from the task. The message carries no payload. */
export function toStepError(thrown: unknown): StepError {
  if (thrown instanceof StepError) return thrown;
  if (isPlatformError(thrown)) {
    return new StepError(stepErrorNameForCode(thrown.code), `${thrown.code}: ${thrown.message}`, {
      cause: thrown,
    });
  }
  return new StepError(STEP_ERRORS.fatal, 'internal: unexpected error', { cause: thrown });
}

/** True for the two names the compiled state machine retries. */
export function isRetryableStepError(name: string): boolean {
  return (
    name === STEP_ERRORS.retryable || name === STEP_ERRORS.throttled || name === STEP_ERRORS.reconcilePending
  );
}

/** The text of anything thrown, without assuming it is an `Error`. */
export function describeError(thrown: unknown): string {
  if (thrown instanceof Error) return thrown.message;
  return typeof thrown === 'string' ? thrown : 'unknown error';
}
