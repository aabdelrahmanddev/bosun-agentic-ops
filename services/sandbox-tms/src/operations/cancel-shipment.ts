import type { Db } from '../db.ts';
import { conflict } from '../errors.ts';
import type { CancelShipmentRequest, CancelShipmentResult } from '../schemas.ts';
import { CancelShipmentResultSchema } from '../schemas.ts';
import type { CallContext, OperationResult } from './support.ts';
import { appendChange, lockShipment, runWrite } from './support.ts';

export type CancelShipmentInput = CancelShipmentRequest & { readonly reference: string };

/**
 * Cancels a shipment. It exists because real systems of record have operations this dangerous. The service
 * itself applies no business rule beyond the shipment's state: keeping an agent away from it is the job of the
 * platform's policies, and the demo shows exactly that.
 */
export function cancelShipment(
  db: Db,
  ctx: CallContext,
  input: CancelShipmentInput,
): Promise<OperationResult<CancelShipmentResult>> {
  return runWrite(db, ctx, 'cancelShipment', async (tx) => {
    const previousStatus = await lockShipment(tx, ctx, input.reference);
    if (previousStatus === 'CANCELLED' || previousStatus === 'DELIVERED') {
      throw conflict(
        'SHIPMENT_NOT_CANCELLABLE',
        `Shipment ${input.reference} is ${previousStatus} and cannot be cancelled.`,
      );
    }

    await tx.query(
      `UPDATE shipments SET status = 'CANCELLED', cancel_reason = :reason, cancelled_at = now()
        WHERE dataset = :dataset AND reference = :reference`,
      { dataset: ctx.dataset, reference: input.reference, reason: input.reason },
    );

    const changeId = await appendChange(tx, ctx, {
      operation: 'cancelShipment',
      reference: input.reference,
      clientRef: null,
      requestHash: null,
      before: { status: previousStatus },
      after: { status: 'CANCELLED', reason: input.reason },
    });

    return {
      applied: true,
      status: 200,
      reference: input.reference,
      body: CancelShipmentResultSchema.parse({
        reference: input.reference,
        status: 'CANCELLED',
        previousStatus,
        changeId,
      }),
    };
  });
}
