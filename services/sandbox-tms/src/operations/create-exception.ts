import { z } from 'zod';
import type { Db } from '../db.ts';
import { epochMs, isoFromMs, queryRows } from '../db.ts';
import { conflict } from '../errors.ts';
import type { CreateExceptionRequest, ExceptionResult } from '../schemas.ts';
import { ExceptionResultSchema } from '../schemas.ts';
import type { CallContext, OperationResult } from './support.ts';
import { appendChange, findChangeByClientRef, lockShipment, requestHash, runWrite } from './support.ts';

const CreatedRowSchema = z.object({ created_at_ms: z.number() });

/**
 * Opens an exception record on a shipment. Like correctWeight it has no native idempotency: a `clientRef`
 * that is already in the change log is refused with 409 and the id of the existing change.
 */
export function createException(
  db: Db,
  ctx: CallContext,
  input: CreateExceptionRequest,
): Promise<OperationResult<ExceptionResult>> {
  return runWrite(db, ctx, 'createException', async (tx) => {
    // An exception may be recorded on a cancelled shipment too: it is a note about the booking, not a change to it.
    await lockShipment(tx, ctx, input.reference);

    const existing = await findChangeByClientRef(tx, ctx, input.clientRef);
    if (existing !== null) {
      throw conflict('CLIENT_REF_ALREADY_USED', 'This clientRef has already been applied.', {
        changeId: existing.id,
      });
    }

    const exceptionId = ctx.newId('exc');
    const created = await queryRows(
      tx,
      CreatedRowSchema,
      `INSERT INTO exceptions (dataset, exception_id, reference, kind, summary, evidence, status)
       VALUES (:dataset, :exception_id, :reference, :kind, :summary, CAST(:evidence AS jsonb), 'OPEN')
       RETURNING ${epochMs('created_at')} AS created_at_ms`,
      {
        dataset: ctx.dataset,
        exception_id: exceptionId,
        reference: input.reference,
        kind: input.kind,
        summary: input.summary,
        evidence: JSON.stringify(input.evidence),
      },
    );
    const row = created[0];
    if (row === undefined) throw new Error('The exception insert returned no row');

    const exception = {
      exceptionId,
      reference: input.reference,
      kind: input.kind,
      summary: input.summary,
      evidence: input.evidence,
      status: 'OPEN',
      createdAt: isoFromMs(row.created_at_ms),
    };
    const changeId = await appendChange(tx, ctx, {
      operation: 'createException',
      reference: input.reference,
      clientRef: input.clientRef,
      requestHash: requestHash('createException', input),
      before: null,
      after: exception,
    });

    return {
      applied: true,
      status: 201,
      reference: input.reference,
      body: ExceptionResultSchema.parse({ ...exception, changeId }),
    };
  });
}
