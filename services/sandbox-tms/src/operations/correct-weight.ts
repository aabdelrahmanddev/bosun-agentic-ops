import { z } from 'zod';
import type { Db } from '../db.ts';
import { queryRows } from '../db.ts';
import { conflict, notFound } from '../errors.ts';
import type { CorrectWeightRequest, WeightCorrectionResult } from '../schemas.ts';
import { WeightCorrectionResultSchema } from '../schemas.ts';
import type { CallContext, OperationResult } from './support.ts';
import {
  appendChange,
  assertNotCancelled,
  findChangeByClientRef,
  lockShipment,
  requestHash,
  runWrite,
} from './support.ts';

const ContainerWeightSchema = z.object({ declared_kg: z.number(), corrected_kg: z.number().nullable() });

export type CorrectWeightInput = CorrectWeightRequest & {
  readonly reference: string;
  readonly containerNo: string;
};

/**
 * Records a corrected weight for one container.
 *
 * Deliberately not idempotent in the way postCharge is. A repeated `clientRef` is not answered with the
 * original result: it is refused with 409 and the id of the existing change, and a caller that lost the first
 * response finds out what happened through findChange. What the service does guarantee is that one
 * `clientRef` is never applied twice.
 */
export function correctWeight(
  db: Db,
  ctx: CallContext,
  input: CorrectWeightInput,
): Promise<OperationResult<WeightCorrectionResult>> {
  return runWrite(db, ctx, 'correctWeight', async (tx) => {
    const status = await lockShipment(tx, ctx, input.reference);

    const existing = await findChangeByClientRef(tx, ctx, input.clientRef);
    if (existing !== null) {
      throw conflict('CLIENT_REF_ALREADY_USED', 'This clientRef has already been applied.', {
        changeId: existing.id,
      });
    }
    assertNotCancelled(status, input.reference);

    const container = { dataset: ctx.dataset, reference: input.reference, container_no: input.containerNo };
    const rows = await queryRows(
      tx,
      ContainerWeightSchema,
      `SELECT declared_kg, corrected_kg FROM containers
        WHERE dataset = :dataset AND reference = :reference AND container_no = :container_no`,
      container,
    );
    const stored = rows[0];
    if (stored === undefined) {
      throw notFound(
        'CONTAINER_NOT_FOUND',
        `Container ${input.containerNo} is not part of shipment ${input.reference}.`,
      );
    }
    // Optimistic check: the caller states the declared weight it based the correction on. If the booking has
    // moved on since the caller read it, the correction is refused instead of being applied to different data.
    if (stored.declared_kg !== input.declaredKg) {
      throw conflict(
        'DECLARED_WEIGHT_MISMATCH',
        `The stored declared weight is ${stored.declared_kg} kg, not ${input.declaredKg} kg. Read the shipment again.`,
      );
    }

    await tx.query(
      `UPDATE containers SET corrected_kg = :corrected_kg
        WHERE dataset = :dataset AND reference = :reference AND container_no = :container_no`,
      { ...container, corrected_kg: input.correctedKg },
    );

    const weights = (correctedKg: number | null) => ({
      containerNo: input.containerNo,
      declaredKg: stored.declared_kg,
      correctedKg,
    });
    const changeId = await appendChange(tx, ctx, {
      operation: 'correctWeight',
      reference: input.reference,
      clientRef: input.clientRef,
      requestHash: requestHash('correctWeight', input),
      before: weights(stored.corrected_kg),
      after: weights(input.correctedKg),
    });

    return {
      applied: true,
      status: 200,
      reference: input.reference,
      body: WeightCorrectionResultSchema.parse({
        reference: input.reference,
        containerNo: input.containerNo,
        declaredKg: stored.declared_kg,
        correctedKg: input.correctedKg,
        previousCorrectedKg: stored.corrected_kg,
        changeId,
      }),
    };
  });
}
