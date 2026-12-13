import type {
  LedgerEntry,
  PolicyDecisionRecord,
  RecordedCallAnswer,
  RecordedCallObject,
  RunId,
} from '@bosun/contracts';
import type { Clock, LedgerKey, LedgerStore, NonceStore, Sleep, Verifier } from '@bosun/core';
import type { CallDeps } from './call.ts';
import type { Logger } from './logger.ts';

/**
 * What the interceptors need from the outside world. `src/adapters/` implements these with DynamoDB and S3
 * through the tenant session; the tests use in-memory versions. Every method throws only when its store
 * cannot be reached; the callers turn that into a denial.
 */

/** The ledger table as one request sees it: the core ports plus the claim of the request's attempt. */
export interface LedgerAccess extends LedgerStore, NonceStore {
  /**
   * The entry and the claim tag of the request whose attempt it records. Writes through this access store
   * its own tag whenever they claim an entry (a new entry, or a new attempt of one).
   */
  readClaim(key: LedgerKey): Promise<{ entry: LedgerEntry; claimTag?: string } | undefined>;
}

export interface ObjectAccess {
  /**
   * Stores a tool result of a run under a key derived from its SHA-256, create-only, and answers the key.
   * Storing the same bytes twice answers the same key.
   */
  putResult(runId: RunId, body: string): Promise<string>;
  /** The bytes under a result key, or `undefined` when there is no such object. */
  getResult(ref: string): Promise<string | undefined>;
  /** Writes a decision record, create-only; a repeated write of the same record is a no-op. */
  putDecision(record: PolicyDecisionRecord): Promise<void>;
  /** Records a call for replay (`recordedCallKey`), create-only; a second write of the same request is a no-op. */
  putCall(record: RecordedCallObject): Promise<void>;
  /** Records the gateway's answer to a call (`recordedCallAnswerKey`), create-only. */
  putCallAnswer(record: RecordedCallAnswer): Promise<void>;
}

/** Milliseconds left before the invocation's deadline; `runIntercepted` measures it. */
export type TimeLeft = () => number;

export interface InterceptorDeps extends CallDeps {
  readonly approvalVerifier: Verifier;
  readonly ledger: (options: { readonly claimTag: string; readonly signal: AbortSignal }) => LedgerAccess;
  readonly objects: (signal: AbortSignal) => ObjectAccess;
  readonly logger: Logger;
  readonly sleep: Sleep;
  readonly clock: Clock;
  /** Hard limit on one invocation, shorter than the function's time-out (10 s). */
  readonly deadlineMs: number;
  /** The ledger's in-flight window; the default of `libs/core` unless a test shortens it. */
  readonly inFlightSeconds?: number;
}
