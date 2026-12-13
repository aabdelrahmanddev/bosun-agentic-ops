import type { Db } from '../db.ts';
import { notFound } from '../errors.ts';
import type { Change } from '../schemas.ts';
import type { CallContext, OperationResult } from './support.ts';
import { findChangeByClientRef, toChange } from './support.ts';

/**
 * The change-log entry written by the write that carried this `clientRef` or `idempotencyKey`.
 *
 * This is the reconcile read: a caller whose write got no response asks here whether it was applied. Because
 * the entry is inserted in the transaction of the change, "found" means applied and "404" means not applied.
 */
export async function findChange(
  db: Db,
  ctx: CallContext,
  input: { readonly clientRef: string },
): Promise<OperationResult<Change>> {
  const row = await findChangeByClientRef(db, ctx, input.clientRef);
  if (row === null) {
    throw notFound('CHANGE_NOT_FOUND', 'No change has been recorded with this reference.');
  }
  return { status: 200, body: toChange(row) };
}
