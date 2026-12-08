export type ErrorCode =
  | 'BAD_REQUEST'
  | 'VALIDATION_FAILED'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'QUOTA_EXCEEDED'
  | 'BUDGET_EXCEEDED'
  | 'POLICY_DENIED'
  | 'EGRESS_DENIED'
  | 'APPROVAL_REQUIRED'
  | 'MODEL_UNAVAILABLE'
  | 'TOOL_FAILED'
  | 'TOOL_NOT_ALLOWED'
  | 'TIMEOUT'
  | 'RECURSION_LIMIT'
  | 'CONTEXT_UNAVAILABLE'
  | 'NOT_CONFIGURED'
  | 'INTERNAL';

const STATUS: Record<ErrorCode, number> = {
  BAD_REQUEST: 400,
  VALIDATION_FAILED: 422,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  QUOTA_EXCEEDED: 429,
  BUDGET_EXCEEDED: 402,
  POLICY_DENIED: 403,
  EGRESS_DENIED: 403,
  APPROVAL_REQUIRED: 202,
  MODEL_UNAVAILABLE: 503,
  TOOL_FAILED: 502,
  TOOL_NOT_ALLOWED: 403,
  TIMEOUT: 504,
  RECURSION_LIMIT: 409,
  CONTEXT_UNAVAILABLE: 503,
  NOT_CONFIGURED: 501,
  INTERNAL: 500,
};

export interface PlatformErrorOptions {
  retryable?: boolean;
  details?: unknown;
  status?: number;
}

/** The single error type that crosses service boundaries. `retryable` drives engine retry decisions. */
export class PlatformError extends Error {
  readonly code: ErrorCode;
  readonly opts: PlatformErrorOptions;
  constructor(code: ErrorCode, message: string, opts: PlatformErrorOptions = {}) {
    super(message);
    this.name = 'PlatformError';
    this.code = code;
    this.opts = opts;
  }
  get status(): number {
    return this.opts.status ?? STATUS[this.code];
  }
  get retryable(): boolean {
    return this.opts.retryable ?? false;
  }
  get details(): unknown {
    return this.opts.details;
  }
  toJSON() {
    return { code: this.code, message: this.message, retryable: this.retryable, details: this.details };
  }
}

export const isPlatformError = (e: unknown): e is PlatformError => e instanceof PlatformError;

export function toErrorInfo(e: unknown): { code: string; message: string; retryable: boolean; details?: unknown } {
  if (isPlatformError(e)) return { code: e.code, message: e.message, retryable: e.retryable, details: e.details };
  const err = e as { message?: string };
  return { code: 'INTERNAL', message: err?.message ?? String(e), retryable: false };
}
