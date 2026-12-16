import { z } from 'zod';
import { epochMs, isoFromMs } from '../db.ts';
import { TmsError } from '../errors.ts';
import type { Charge, ChargeResult } from '../schemas.ts';
import { ChargeSchema } from '../schemas.ts';
import type { ChangeRow } from './support.ts';

/** Column list shared by every statement that reads or returns a charge. */
export const CHARGE_COLUMNS = `charge_id, reference, container_no, charge_type, amount_minor, currency, status,
  void_reason, ${epochMs('posted_at')} AS posted_at_ms, ${epochMs('voided_at')} AS voided_at_ms`;

export const ChargeRowSchema = z.object({
  charge_id: z.string(),
  reference: z.string(),
  container_no: z.string(),
  charge_type: z.string(),
  amount_minor: z.number(),
  currency: z.string(),
  status: z.string(),
  void_reason: z.string().nullable(),
  posted_at_ms: z.number(),
  voided_at_ms: z.number().nullable(),
});

export function toCharge(row: z.infer<typeof ChargeRowSchema>): Charge {
  return ChargeSchema.parse({
    chargeId: row.charge_id,
    reference: row.reference,
    containerNo: row.container_no,
    chargeType: row.charge_type,
    amountMinor: row.amount_minor,
    currency: row.currency,
    status: row.status,
    postedAt: isoFromMs(row.posted_at_ms),
    voidedAt: row.voided_at_ms === null ? null : isoFromMs(row.voided_at_ms),
    voidReason: row.void_reason,
  });
}

/**
 * The stored result of the request that first used this key, or 422 when the key belongs to something else.
 * The original result is the `after` state of the change-log entry, so a replay returns what the first call
 * returned even if the charge has been voided since.
 */
export function replayCharge(
  existing: ChangeRow,
  operation: 'postCharge' | 'voidCharge',
  hash: string,
): ChargeResult {
  if (existing.operation !== operation || existing.request_hash !== hash || existing.after_state === null) {
    throw new TmsError(
      422,
      'IDEMPOTENCY_KEY_REUSED',
      'This idempotencyKey was already used with a different request.',
      { changeId: existing.id },
    );
  }
  const original: unknown = JSON.parse(existing.after_state);
  return { ...ChargeSchema.parse(original), changeId: existing.id };
}
