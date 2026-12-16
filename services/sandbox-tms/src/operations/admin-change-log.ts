import type { Db } from '../db.ts';
import type { ChangeLog, ChangeLogQuery } from '../schemas.ts';
import type { CallContext, OperationResult } from './support.ts';
import { listChanges } from './support.ts';

const DEFAULT_LIMIT = 200;

/** The change log as shown to the audience: what was written, by which client, with the state before and after. */
export async function listChangeLog(
  db: Db,
  ctx: CallContext,
  query: ChangeLogQuery,
): Promise<OperationResult<ChangeLog>> {
  const entries = await listChanges(db, ctx, {
    reference: query.reference,
    sinceLastReset: query.sinceLastReset === 'true',
    limit: query.limit ?? DEFAULT_LIMIT,
  });
  return { status: 200, body: { entries } };
}
