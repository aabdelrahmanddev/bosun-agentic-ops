import { z } from 'zod';
import type { Db, Queryable } from '../db.ts';
import { epochMs, isoFromMs, queryRows } from '../db.ts';
import type { Fault, FaultList, PutFaultRequest } from '../schemas.ts';
import { FaultSchema } from '../schemas.ts';
import type { CallContext, OperationResult, State } from './support.ts';
import { appendChange } from './support.ts';

const FAULT_COLUMNS = `operation, mode, remaining, delay_ms, ${epochMs('updated_at')} AS updated_at_ms`;

const FaultRowSchema = z.object({
  operation: z.string(),
  mode: z.string(),
  remaining: z.number(),
  delay_ms: z.number(),
  updated_at_ms: z.number(),
});

type FaultRow = z.infer<typeof FaultRowSchema>;

function toFault(row: FaultRow): Fault {
  return FaultSchema.parse({
    operation: row.operation,
    mode: row.mode,
    remaining: row.remaining,
    delayMs: row.delay_ms,
    armed: row.remaining > 0,
    updatedAt: isoFromMs(row.updated_at_ms),
  });
}

const faultState = (row: FaultRow): State => ({
  operation: row.operation,
  mode: row.mode,
  remaining: row.remaining,
  delayMs: row.delay_ms,
});

async function selectFaults(db: Queryable, ctx: CallContext): Promise<FaultRow[]> {
  return queryRows(
    db,
    FaultRowSchema,
    `SELECT ${FAULT_COLUMNS} FROM faults WHERE dataset = :dataset ORDER BY operation`,
    { dataset: ctx.dataset },
  );
}

export async function listFaults(db: Db, ctx: CallContext): Promise<OperationResult<FaultList>> {
  const rows = await selectFaults(db, ctx);
  return { status: 200, body: { faults: rows.map(toFault) } };
}

/**
 * Arms the fault switch for one operation, or disarms it with `remaining: 0`. While armed, the next matching
 * write commits and then loses its response (see runWrite). Arming and disarming are change-log entries, so
 * the log shows that a lost response was staged and by whom.
 */
export async function putFault(
  db: Db,
  ctx: CallContext,
  input: PutFaultRequest,
): Promise<OperationResult<FaultList>> {
  return db.transaction(async (tx) => {
    const previous = await queryRows(
      tx,
      FaultRowSchema,
      `SELECT ${FAULT_COLUMNS} FROM faults WHERE dataset = :dataset AND operation = :operation FOR UPDATE`,
      { dataset: ctx.dataset, operation: input.operation },
    );
    const stored = await queryRows(
      tx,
      FaultRowSchema,
      `INSERT INTO faults (dataset, operation, mode, remaining, delay_ms)
       VALUES (:dataset, :operation, :mode, :remaining, :delay_ms)
       ON CONFLICT (dataset, operation) DO UPDATE
         SET mode = EXCLUDED.mode, remaining = EXCLUDED.remaining, delay_ms = EXCLUDED.delay_ms, updated_at = now()
       RETURNING ${FAULT_COLUMNS}`,
      {
        dataset: ctx.dataset,
        operation: input.operation,
        mode: input.mode,
        remaining: input.remaining,
        delay_ms: input.delayMs ?? 0,
      },
    );
    const row = stored[0];
    if (row === undefined) throw new Error('The fault upsert returned no row');
    const before = previous[0];

    await appendChange(tx, ctx, {
      operation: input.remaining > 0 ? 'fault.armed' : 'fault.disarmed',
      reference: null,
      clientRef: null,
      requestHash: null,
      before: before === undefined ? null : faultState(before),
      after: faultState(row),
    });

    const rows = await selectFaults(tx, ctx);
    return { status: 200, body: { faults: rows.map(toFault) } };
  });
}
