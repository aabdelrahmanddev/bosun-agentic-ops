import { z } from 'zod';
import { EnvironmentSchema, RunIdSchema, TenantIdSchema } from './ids.ts';
import { IsoDateTimeSchema, JsonObjectSchema, Sha256HexSchema } from './primitives.ts';

/**
 * One record of a run's audit chain (§9.4). The executor and the interceptors write them as objects under
 * `auditObjectKey`; the control plane walks the chain to verify it. A record names its run, so a record of
 * one run cannot be spliced into the chain of another.
 */
export const AuditRecordSchema = z.strictObject({
  tenantId: TenantIdSchema,
  environment: EnvironmentSchema,
  runId: RunIdSchema,
  /** Position in the chain, from 0, without gaps. Also the number in the object key. */
  index: z.int().nonnegative(),
  time: IsoDateTimeSchema,
  /** What happened: `step.completed`, `tool.called`, `policy.decision`, `approval.decided`, `ledger.committed`. */
  type: z.string().min(1).max(64),
  /** Ids, hashes and references. Never a prompt or a tool payload. */
  body: JsonObjectSchema,
  /** `hash` of the record before this one; `AUDIT_GENESIS_HASH` for index 0. */
  prevHash: Sha256HexSchema,
  /** SHA-256 of the canonical JSON of every other field, with the version prefix below. */
  hash: Sha256HexSchema,
});
export type AuditRecord = z.infer<typeof AuditRecordSchema>;

/** `prevHash` of the first record of a chain. */
export const AUDIT_GENESIS_HASH = '0'.repeat(64);

/** Version prefix of the hashed bytes, so that the rule can change without old and new hashes colliding. */
export const AUDIT_CANONICAL_VERSION = 'bosun.audit.v1';
