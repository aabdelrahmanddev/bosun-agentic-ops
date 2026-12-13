import { z } from 'zod';
import type { Db } from '../db.ts';
import { queryRows } from '../db.ts';
import { notFound } from '../errors.ts';
import type { ResetResult } from '../schemas.ts';
import { ResetResultSchema } from '../schemas.ts';
import type { Seed } from '../seed.ts';
import { loadSeed } from '../seed.ts';
import type { CallContext, OperationResult } from './support.ts';
import { appendChange } from './support.ts';

const RemovedFaultSchema = z.object({
  operation: z.string(),
  mode: z.string(),
  remaining: z.number(),
  delay_ms: z.number(),
});

/**
 * Restores the caller's dataset to its seed and clears its fault switch, in one transaction.
 *
 * The change log is kept. It is append-only, so a reset cannot empty it, and it should not: the log of a
 * system of record is the one thing a reset must not rewrite. Two consequences are intended. A `clientRef` or
 * `idempotencyKey` used before a reset stays used, as it would in a real system. And the log's reader can ask
 * for the entries since the last reset (`sinceLastReset=true`) to see one rehearsal at a time.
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

    const counts = await loadSeed(tx, seed);
    const changeId = await appendChange(tx, ctx, {
      operation: 'admin.reset',
      reference: null,
      clientRef: null,
      requestHash: null,
      before: null,
      after: { ...counts },
    });

    return { status: 200, body: ResetResultSchema.parse({ dataset: ctx.dataset, ...counts, changeId }) };
  });
}
