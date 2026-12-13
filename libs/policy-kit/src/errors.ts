/**
 * Errors the kit throws for misuse and malformed input. Decision functions (`authorize`, `replaySession`)
 * never let one escape: they turn it into a deny, because an error on a decision path must never read as
 * "no objection".
 *
 * The codes are local until `@bosun/contracts` is wired in; each maps onto a `PlatformError` code there
 * (`validation` for all but the last, which is `internal`).
 */
export const POLICY_KIT_ERROR_CODES = [
  /** A template placeholder is unknown, unfilled or malformed. */
  'template',
  /** A tool descriptor cannot be turned into a Cedar schema. */
  'tool_schema',
  /** A policy set cannot be loaded: a duplicate id, a document that is not exactly one policy, a parse failure. */
  'policy_set',
  /** A policy uses a construct the local evaluators cannot evaluate. */
  'unsupported_locally',
  /** The probe grid would be larger than the caller allowed. */
  'probe_grid_too_large',
  /** A pack or a fixture on disk does not match its format, or its files and its manifest disagree. */
  'pack',
  /** `init()` was not awaited before the first call. */
  'not_initialised',
] as const;

export type PolicyKitErrorCode = (typeof POLICY_KIT_ERROR_CODES)[number];

export class PolicyKitError extends Error {
  readonly code: PolicyKitErrorCode;

  constructor(code: PolicyKitErrorCode, message: string) {
    super(message);
    this.name = 'PolicyKitError';
    this.code = code;
  }
}

/** The text of anything thrown, without assuming it is an `Error`. */
export function describeError(thrown: unknown): string {
  if (thrown instanceof Error) return thrown.message;
  return typeof thrown === 'string' ? thrown : 'unknown error';
}
