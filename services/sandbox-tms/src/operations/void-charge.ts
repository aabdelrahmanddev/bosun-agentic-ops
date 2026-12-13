import type { Db } from '../db.ts';
import { queryRows } from '../db.ts';
import { conflict, notFound } from '../errors.ts';
import type { ChargeResult, VoidChargeRequest } from '../schemas.ts';
import { ChargeResultSchema } from '../schemas.ts';
import { CHARGE_COLUMNS, ChargeRowSchema, replayCharge, toCharge } from './charges.ts';
import type { CallContext, OperationResult } from './support.ts';
import { appendChange, findChangeByClientRef, requestHash, runWrite } from './support.ts';

export type VoidChargeInput = VoidChargeRequest & { readonly chargeId: string };

/**
 * Voids a posted charge. Natively idempotent in the same way as postCharge. A charge is never deleted: it
 * stays on the shipment with status VOID, so the booking shows that it existed.
 */
export function voidCharge(
  db: Db,
  ctx: CallContext,
  input: VoidChargeInput,
): Promise<OperationResult<ChargeResult>> {
  const hash = requestHash('voidCharge', input);
  return runWrite(db, ctx, 'voidCharge', async (tx) => {
    const charge = { dataset: ctx.dataset, charge_id: input.chargeId };
    // The row lock plays the part the shipment lock plays elsewhere: a duplicate void waits here.
    const rows = await queryRows(
      tx,
      ChargeRowSchema,
      `SELECT ${CHARGE_COLUMNS} FROM charges WHERE dataset = :dataset AND charge_id = :charge_id FOR UPDATE`,
      charge,
    );
    const stored = rows[0];
    if (stored === undefined) throw notFound('CHARGE_NOT_FOUND', `Charge ${input.chargeId} does not exist.`);

    const existing = await findChangeByClientRef(tx, ctx, input.idempotencyKey);
    if (existing !== null) {
      return { applied: false, body: replayCharge(existing, 'voidCharge', hash) };
    }
    if (stored.status === 'VOID') {
      throw conflict('CHARGE_ALREADY_VOID', `Charge ${input.chargeId} is already void.`);
    }

    const updated = await queryRows(
      tx,
      ChargeRowSchema,
      `UPDATE charges SET status = 'VOID', voided_at = now(), void_reason = :reason
        WHERE dataset = :dataset AND charge_id = :charge_id
        RETURNING ${CHARGE_COLUMNS}`,
      { ...charge, reason: input.reason },
    );
    const row = updated[0];
    if (row === undefined) throw new Error('The charge update returned no row');
    const voided = toCharge(row);

    const changeId = await appendChange(tx, ctx, {
      operation: 'voidCharge',
      reference: stored.reference,
      clientRef: input.idempotencyKey,
      requestHash: hash,
      before: toCharge(stored),
      after: voided,
    });

    return {
      applied: true,
      status: 200,
      reference: stored.reference,
      body: ChargeResultSchema.parse({ ...voided, changeId }),
    };
  });
}
