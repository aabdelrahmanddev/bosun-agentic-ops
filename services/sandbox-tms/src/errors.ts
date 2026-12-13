/** Stable error codes of the TMS API. Callers branch on `code`, never on `message`. */
export type ErrorCode =
  | 'UNAUTHENTICATED'
  | 'SCOPE_MISSING'
  | 'DATASET_SCOPE_INVALID'
  | 'ROUTE_NOT_FOUND'
  | 'METHOD_NOT_ALLOWED'
  | 'INVALID_JSON'
  | 'PAYLOAD_TOO_LARGE'
  | 'VALIDATION_FAILED'
  | 'SHIPMENT_NOT_FOUND'
  | 'CONTAINER_NOT_FOUND'
  | 'CHARGE_NOT_FOUND'
  | 'CHANGE_NOT_FOUND'
  | 'DATASET_NOT_FOUND'
  | 'DECLARED_WEIGHT_MISMATCH'
  | 'CLIENT_REF_ALREADY_USED'
  | 'SHIPMENT_CANCELLED'
  | 'SHIPMENT_NOT_CANCELLABLE'
  | 'CHARGE_ALREADY_VOID'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'INTERNAL_ERROR';

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export interface ErrorExtra {
  /** The change-log entry that already holds the caller's `clientRef` or `idempotencyKey`. */
  readonly changeId?: string;
  readonly issues?: readonly ValidationIssue[];
}

/** An expected failure with an HTTP status. Anything else that is thrown becomes a 500 without detail. */
export class TmsError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly extra: ErrorExtra;

  constructor(status: number, code: ErrorCode, message: string, extra: ErrorExtra = {}) {
    super(message);
    this.name = 'TmsError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const notFound = (
  code:
    | 'SHIPMENT_NOT_FOUND'
    | 'CONTAINER_NOT_FOUND'
    | 'CHARGE_NOT_FOUND'
    | 'CHANGE_NOT_FOUND'
    | 'DATASET_NOT_FOUND',
  message: string,
): TmsError => new TmsError(404, code, message);

export const conflict = (
  code:
    | 'DECLARED_WEIGHT_MISMATCH'
    | 'CLIENT_REF_ALREADY_USED'
    | 'SHIPMENT_CANCELLED'
    | 'SHIPMENT_NOT_CANCELLABLE'
    | 'CHARGE_ALREADY_VOID',
  message: string,
  extra: ErrorExtra = {},
): TmsError => new TmsError(409, code, message, extra);
