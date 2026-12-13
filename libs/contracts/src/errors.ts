import { z } from 'zod';
import { type JsonObject, JsonObjectSchema } from './primitives.ts';

/**
 * Stable error codes. A code is part of the contract: clients, the state machine's retry rules and the run
 * timeline match on it, so a code is never renamed and its meaning never changes.
 */
export const ERROR_CODES = [
  /** The input did not match its schema or broke a stated rule. Never retried. */
  'validation',
  /** No valid identity on the request. */
  'unauthenticated',
  /** The identity is known and may not do this. */
  'forbidden',
  /** The thing does not exist for this tenant. Cross-tenant ids also answer with this. */
  'not_found',
  /** The request conflicts with the current state (stale version, illegal transition). */
  'conflict',
  /** Too many requests or runs for this tenant. The response carries `Retry-After`. */
  'rate_limited',
  /** The policy engine or the interceptor refused the tool call. Never retried. */
  'policy_denied',
  /** The call needs a human approval before it may be made. */
  'approval_required',
  /** An approval token was missing, expired, already used, or bound to a different action. */
  'approval_invalid',
  /** The run or the tenant has spent its budget. Never retried. */
  'budget_exceeded',
  /** The run passed its deadline. */
  'deadline_exceeded',
  /** The same idempotency key was used with a different action. Never retried. */
  'idempotency_conflict',
  /** A previous attempt of this write may have landed; the caller must run the tool's reconcile read. */
  'reconcile_required',
  /** The target rejected the call definitely: nothing happened, a retry is allowed. */
  'tool_failed',
  /** The outcome of a write cannot be established by the platform; a person reconciles it. */
  'tool_outcome_unknown',
  /** A temporal policy changed and the gateway refused the policy session (409); nothing was sent. */
  'policy_session_invalidated',
  /** A model, a tool target or an AWS service did not answer in time. */
  'upstream_timeout',
  /** The Workflow Spec did not compile. `details.issues` lists why. */
  'compile_error',
  /** A tenant boundary check failed. Always a deny, always an alarm. */
  'isolation_violation',
  /** Anything unexpected. On a decision path this is treated as a deny. */
  'internal',
] as const;

export const ErrorCodeSchema = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

/** HTTP status the control-plane API answers with for each code. */
export const ERROR_HTTP_STATUS: Readonly<Record<ErrorCode, number>> = {
  validation: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  policy_denied: 403,
  approval_required: 403,
  approval_invalid: 403,
  budget_exceeded: 429,
  deadline_exceeded: 504,
  idempotency_conflict: 409,
  reconcile_required: 409,
  tool_failed: 502,
  tool_outcome_unknown: 502,
  policy_session_invalidated: 409,
  upstream_timeout: 504,
  compile_error: 422,
  isolation_violation: 403,
  internal: 500,
};

/** The JSON body of every error response of the API. */
export const ErrorBodySchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    /** Safe to show to a user. Never contains a secret, a prompt or a tool payload. */
    message: z.string(),
    details: JsonObjectSchema.optional(),
    /** Trace id of the request, so support can find it. */
    traceId: z.string().optional(),
  }),
});
export type ErrorBody = z.infer<typeof ErrorBodySchema>;

export interface PlatformErrorOptions {
  /** Structured context for the caller. Must not contain secrets, prompts or tool payloads. */
  details?: JsonObject;
  /** The underlying error. Kept for logs; never serialised to a client. */
  cause?: unknown;
}

/** The one error type thrown across package boundaries. */
export class PlatformError extends Error {
  readonly code: ErrorCode;
  readonly details: JsonObject;

  constructor(code: ErrorCode, message: string, options: PlatformErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'PlatformError';
    this.code = code;
    this.details = options.details ?? {};
  }

  /** HTTP status for this error's code. */
  get status(): number {
    return ERROR_HTTP_STATUS[this.code];
  }

  /** The response body for this error. The cause is deliberately left out. */
  toBody(traceId?: string): ErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(Object.keys(this.details).length > 0 ? { details: this.details } : {}),
        ...(traceId === undefined ? {} : { traceId }),
      },
    };
  }

  /** Rebuilds the error on the client side of an HTTP call. */
  static fromBody(body: ErrorBody): PlatformError {
    return new PlatformError(
      body.error.code,
      body.error.message,
      body.error.details === undefined ? {} : { details: body.error.details },
    );
  }
}

/** Type guard that also narrows on the code, for `catch` blocks. */
export function isPlatformError(value: unknown, code?: ErrorCode): value is PlatformError {
  return value instanceof PlatformError && (code === undefined || value.code === code);
}
