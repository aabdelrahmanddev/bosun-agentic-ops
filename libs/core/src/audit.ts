import {
  AUDIT_CANONICAL_VERSION,
  AUDIT_GENESIS_HASH,
  type AuditRecord,
  AuditRecordSchema,
  type Environment,
  type JsonObject,
  PlatformError,
  type RunId,
  type Sha256Hex,
  type TenantId,
} from '@bosun/contracts';
import { hashJson } from './hashing.ts';

/**
 * The hash chain of a run's audit trail (§9.4). Each record carries the hash of the one before it, and the
 * hash of the last record is stored in the registry when the run ends, so a record that is changed, removed,
 * reordered or cut off the end is detectable by anyone who can read the objects.
 */

function recordHash(record: Omit<AuditRecord, 'hash'>): Sha256Hex {
  const { tenantId, environment, runId, index, time, type, body, prevHash } = record;
  return hashJson({
    v: AUDIT_CANONICAL_VERSION,
    tenantId,
    environment,
    runId,
    index,
    time,
    type,
    body,
    prevHash,
  });
}

export interface AuditEntry {
  readonly tenantId: TenantId;
  readonly environment: Environment;
  readonly runId: RunId;
  /** When it happened, as an ISO-8601 UTC string from the caller's clock. */
  readonly time: string;
  readonly type: string;
  /** Ids, hashes and references only. */
  readonly body: JsonObject;
}

/**
 * Builds the record that follows `previous` (or the first record of a chain). The caller writes it under
 * `auditObjectKey(..., record.index)` with a create-only put, so two writers cannot both take an index.
 */
export function appendRecord(previous: AuditRecord | undefined, entry: AuditEntry): AuditRecord {
  if (
    previous !== undefined &&
    (previous.runId !== entry.runId ||
      previous.tenantId !== entry.tenantId ||
      previous.environment !== entry.environment)
  ) {
    throw new PlatformError('validation', 'An audit record can only follow a record of the same run.');
  }
  const unsigned = {
    tenantId: entry.tenantId,
    environment: entry.environment,
    runId: entry.runId,
    index: previous === undefined ? 0 : previous.index + 1,
    time: entry.time,
    type: entry.type,
    body: entry.body,
    prevHash: previous === undefined ? AUDIT_GENESIS_HASH : previous.hash,
  };
  return AuditRecordSchema.parse({ ...unsigned, hash: recordHash(unsigned) });
}

export type ChainVerification =
  | {
      readonly verified: true;
      readonly recordCount: number;
      /** Hash of the last record; `undefined` for an empty chain. */
      readonly chainHash: Sha256Hex | undefined;
    }
  | {
      readonly verified: false;
      readonly recordCount: number;
      /** Position in the list given, from 0, of the first record that does not fit. */
      readonly brokenAt: number;
      /**
       * - `malformed`: not an audit record.
       * - `wrong_run`: belongs to another run, tenant or environment than the first record.
       * - `wrong_index`: a record is missing, repeated or out of order.
       * - `broken_link`: `prevHash` is not the hash of the record before.
       * - `hash_mismatch`: the record's content does not give its hash, so it was changed.
       * - `final_hash_mismatch`: the chain is intact but does not end where the registry says, so its end
       *   was cut off or replaced. `brokenAt` is then the number of records.
       */
      readonly reason:
        | 'malformed'
        | 'wrong_run'
        | 'wrong_index'
        | 'broken_link'
        | 'hash_mismatch'
        | 'final_hash_mismatch';
    };

/**
 * Walks a run's records in the order of their object keys and returns the first broken link. With
 * `expectedFinalHash`, the hash the registry stored when the run ended, a chain whose tail was removed
 * fails too.
 */
export function verifyChain(records: readonly unknown[], expectedFinalHash?: Sha256Hex): ChainVerification {
  const recordCount = records.length;
  let previous: AuditRecord | undefined;
  for (const [position, candidate] of records.entries()) {
    const broken = (reason: Exclude<ChainVerification, { verified: true }>['reason']): ChainVerification => ({
      verified: false,
      recordCount,
      brokenAt: position,
      reason,
    });
    const parsed = AuditRecordSchema.safeParse(candidate);
    if (!parsed.success) return broken('malformed');
    const record = parsed.data;
    if (
      previous !== undefined &&
      (record.runId !== previous.runId ||
        record.tenantId !== previous.tenantId ||
        record.environment !== previous.environment)
    ) {
      return broken('wrong_run');
    }
    if (record.index !== position) return broken('wrong_index');
    if (record.prevHash !== (previous === undefined ? AUDIT_GENESIS_HASH : previous.hash)) {
      return broken('broken_link');
    }
    const { hash, ...unsigned } = record;
    if (recordHash(unsigned) !== hash) return broken('hash_mismatch');
    previous = record;
  }
  const chainHash = previous?.hash;
  if (expectedFinalHash !== undefined && chainHash !== expectedFinalHash) {
    return { verified: false, recordCount, brokenAt: recordCount, reason: 'final_hash_mismatch' };
  }
  return { verified: true, recordCount, chainHash };
}
