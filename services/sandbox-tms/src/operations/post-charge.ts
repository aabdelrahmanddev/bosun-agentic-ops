import { z } from 'zod';
import type { Db } from '../db.ts';
import { queryRows } from '../db.ts';
import { notFound } from '../errors.ts';
import type { ChargeResult, PostChargeRequest } from '../schemas.ts';
import { ChargeResultSchema } from '../schemas.ts';
import { CHARGE_COLUMNS, ChargeRowSchema, replayCharge, toCharge } from './charges.ts';
import type { CallContext, OperationResult } from './support.ts';
import {
  appendChange,
  assertNotCancelled,
  findChangeByClientRef,
  lockShipment,
  requestHash,
  runWrite,
} from './support.ts';

const ContainerExistsSchema = z.object({ container_no: z.string() });

/**
 * Posts a charge against a container. Natively idempotent: the same `idempotencyKey` with the same request
 * returns the original charge with 200 and creates nothing; with a different request it is refused with 422.
 */
export function postCharge(
  db: Db,
  ctx: CallContext,
  input: PostChargeRequest,
): Promise<OperationResult<ChargeResult>> {
  const hash = requestHash('postCharge', input);
  return runWrite(db, ctx, 'postCharge', async (tx) => {
    const status = await lockShipment(tx, ctx, input.reference);

    const existing = await findChangeByClientRef(tx, ctx, input.idempotencyKey);
    if (existing !== null) {
      return { applied: false, body: replayCharge(existing, 'postCharge', hash) };
    }
    assertNotCancelled(status, input.reference);

    const container = { dataset: ctx.dataset, reference: input.reference, container_no: input.containerNo };
    const containers = await queryRows(
      tx,
      ContainerExistsSchema,
      `SELECT container_no FROM containers
        WHERE dataset = :dataset AND reference = :reference AND container_no = :container_no`,
      container,
    );
    if (containers.length === 0) {
      throw notFound(
        'CONTAINER_NOT_FOUND',
        `Container ${input.containerNo} is not part of shipment ${input.reference}.`,
      );
    }

    const inserted = await queryRows(
      tx,
      ChargeRowSchema,
      `INSERT INTO charges (dataset, charge_id, reference, container_no, charge_type, amount_minor, currency, status)
       VALUES (:dataset, :charge_id, :reference, :container_no, :charge_type, :amount_minor, :currency, 'POSTED')
       RETURNING ${CHARGE_COLUMNS}`,
      {
        ...container,
        charge_id: ctx.newId('chg'),
        charge_type: input.chargeType,
        amount_minor: input.amountMinor,
        currency: input.currency,
      },
    );
    const row = inserted[0];
    if (row === undefined) throw new Error('The charge insert returned no row');
    const charge = toCharge(row);

    const changeId = await appendChange(tx, ctx, {
      operation: 'postCharge',
      reference: input.reference,
      clientRef: input.idempotencyKey,
      requestHash: hash,
      before: null,
      after: charge,
    });

    return {
      applied: true,
      status: 201,
      reference: input.reference,
      body: ChargeResultSchema.parse({ ...charge, changeId }),
    };
  });
}
