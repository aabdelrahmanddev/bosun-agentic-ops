import { z } from 'zod';
import type { Db, Queryable } from '../db.ts';
import { queryRows } from '../db.ts';
import { notFound } from '../errors.ts';
import type { Charge, ResetResult } from '../schemas.ts';
import { ResetResultSchema } from '../schemas.ts';
import type { Seed } from '../seed.ts';
import { loadSeed } from '../seed.ts';
import { CHARGE_COLUMNS, ChargeRowSchema, toCharge } from './charges.ts';
import type { CallContext, OperationResult } from './support.ts';
import { appendChange } from './support.ts';

const RemovedFaultSchema = z.object({
  operation: z.string(),
  mode: z.string(),
  remaining: z.number(),
  delay_ms: z.number(),
});

/** The reason a reset writes on each charge it voids. */
export const RESET_VOID_REASON = 'Voided by a reset of the dataset';

/**
 * Voids every charge that callers posted and that is still POSTED, and records each void. A charge is never
 * deleted (see voidCharge), and a reset is no exception: the charges of an earlier rehearsal stay on their
 * shipment as VOID. That is what lets a rehearsal post its fees again: the fee rule counts the voided charges of
 * its type on the container, and that count is part of the fee's idempotency key, so the next post carries a
 * key no earlier rehearsal used. The seed's own charges are left to loadSeed, which restores them.
 */
async function voidPostedCharges(tx: Queryable, ctx: CallContext, seed: Seed): Promise<Charge[]> {
  const seedChargeIds = seed.shipments.flatMap((shipment) =>
    shipment.charges.map((charge) => charge.chargeId),
  );
  const before = await queryRows(
    tx,
    ChargeRowSchema,
    `SELECT ${CHARGE_COLUMNS} FROM charges
      WHERE dataset = :dataset AND status = 'POSTED'
        AND charge_id NOT IN (SELECT jsonb_array_elements_text(CAST(:seed_ids AS jsonb)))
      ORDER BY posted_at, charge_id
      FOR UPDATE`,
    { dataset: ctx.dataset, seed_ids: JSON.stringify(seedChargeIds) },
  );
  if (before.length === 0) return [];

  // By the ids read above, so that a charge committed in between is neither voided nor left out of the log.
  const after = await queryRows(
    tx,
    ChargeRowSchema,
    `UPDATE charges SET status = 'VOID', voided_at = now(), void_reason = :reason
      WHERE dataset = :dataset
        AND charge_id IN (SELECT jsonb_array_elements_text(CAST(:charge_ids AS jsonb)))
      RETURNING ${CHARGE_COLUMNS}`,
    {
      dataset: ctx.dataset,
      reason: RESET_VOID_REASON,
      charge_ids: JSON.stringify(before.map((row) => row.charge_id)),
    },
  );
  const voided = new Map(after.map((row) => [row.charge_id, toCharge(row)]));

  const charges: Charge[] = [];
  for (const row of before) {
    const charge = voided.get(row.charge_id);
    if (charge === undefined) throw new Error(`The void of charge ${row.charge_id} returned no row`);
    await appendChange(tx, ctx, {
      operation: 'charge.voided',
      reference: row.reference,
      clientRef: null,
      requestHash: null,
      before: toCharge(row),
      after: charge,
    });
    charges.push(charge);
  }
  return charges;
}

/**
 * Restores the caller's dataset to its seed and clears its fault switch, in one transaction.
 *
 * The change log is kept. It is append-only, so a reset cannot empty it, and it should not: the log of a
 * system of record is the one thing a reset must not rewrite. Two consequences are intended. A `clientRef` or
 * `idempotencyKey` used before a reset stays used, as it would in a real system. And the log's reader can ask
 * for the entries since the last reset (`sinceLastReset=true`) to see one rehearsal at a time.
 *
 * Charges callers posted are kept too, voided (see voidPostedCharges). Each disarmed fault and each voided
 * charge is one entry, written before the reset's own entry, so they close the previous rehearsal and a reader
 * of `sinceLastReset` does not see them.
 */
export async function resetDataset(
  db: Db,
  ctx: CallContext,
  seed: Seed | undefined,
): Promise<OperationResult<ResetResult>> {
  if (seed === undefined || seed.dataset !== ctx.dataset) {
    throw notFound('DATASET_NOT_FOUND', `No seed data exists for dataset ${ctx.dataset}.`);
  }
  return db.transaction(async (tx) => {
    const faults = await queryRows(
      tx,
      RemovedFaultSchema,
      'DELETE FROM faults WHERE dataset = :dataset RETURNING operation, mode, remaining, delay_ms',
      { dataset: ctx.dataset },
    );
    for (const fault of faults.filter((row) => row.remaining > 0)) {
      await appendChange(tx, ctx, {
        operation: 'fault.disarmed',
        reference: null,
        clientRef: null,
        requestHash: null,
        before: {
          operation: fault.operation,
          mode: fault.mode,
          remaining: fault.remaining,
          delayMs: fault.delay_ms,
        },
        after: null,
      });
    }

    const voided = await voidPostedCharges(tx, ctx, seed);
    const counts = { ...(await loadSeed(tx, seed)), voidedCharges: voided.length };
    const changeId = await appendChange(tx, ctx, {
      operation: 'admin.reset',
      reference: null,
      clientRef: null,
      requestHash: null,
      before: null,
      after: counts,
    });

    return { status: 200, body: ResetResultSchema.parse({ dataset: ctx.dataset, ...counts, changeId }) };
  });
}
