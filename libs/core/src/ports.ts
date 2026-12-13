/**
 * The ports of `@bosun/core`: everything the package needs from the outside world, as interfaces the caller
 * passes in. The services supply the AWS implementations (KMS, DynamoDB, timers); tests supply in-memory ones.
 * Nothing in `src/` reads a clock, a random source, the environment, a file or the network on its own.
 */

/** The wall clock. */
export interface Clock {
  now(): Date;
}

/** A number in [0, 1), like `Math.random`. Used for backoff jitter only, never for anything secret. */
export type Random = () => number;

/** Cryptographically strong random bytes, for token nonces. */
export interface RandomBytes {
  bytes(length: number): Uint8Array;
}

/**
 * Waits. Must settle promptly when the signal aborts, by resolving or rejecting; either is accepted.
 * In production this is `timers/promises.setTimeout`.
 */
export type Sleep = (milliseconds: number, signal?: AbortSignal) => Promise<void>;

/** Signs with one asymmetric key (KMS `Sign` with `SIGNING_ALGORITHM` in production). */
export interface Signer {
  /** The key id, ARN or alias written into the envelope's `kid`. Must not contain a ".". */
  readonly keyId: string;
  sign(message: Uint8Array, signal?: AbortSignal): Promise<Uint8Array>;
}

/**
 * Verifies a signature with the public key the deployer configured. An implementation answers `false` for a
 * key id it does not hold; it never fetches a key named by the token.
 */
export interface Verifier {
  verify(
    input: { keyId: string; message: Uint8Array; signature: Uint8Array },
    signal?: AbortSignal,
  ): Promise<boolean>;
}

/** Seconds since the epoch, rounded down: the unit of `iat`, `exp` and DynamoDB time-to-live. */
export function epochSeconds(clock: Clock): number {
  return Math.floor(clock.now().getTime() / 1000);
}

/** The current instant as the ISO-8601 UTC string records carry. */
export function isoNow(clock: Clock): string {
  return clock.now().toISOString();
}
