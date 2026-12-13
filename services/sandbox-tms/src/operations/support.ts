import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Db, Queryable } from '../db.ts';
import { epochMs, isoFromMs, queryRows } from '../db.ts';
import { conflict, notFound } from '../errors.ts';
import type { Change, ShipmentStatus, WriteOperation } from '../schemas.ts';
import { ChangeSchema, ShipmentStatusSchema } from '../schemas.ts';

export type IdPrefix = 'chg' | 'exc' | 'log';

/** What every operation knows about its caller. Both values come from the verified token (see auth.ts). */
export interface CallContext {
  readonly dataset: string;
  readonly actor: string;
  readonly newId: (prefix: IdPrefix) => string;
}

export interface OperationResult<T> {
  readonly status: 200 | 201;
  readonly body: T;
  /** Set when the fault switch fired: the work is committed, but the router must not send this result. */
  readonly dropResponse?: { readonly delayMs: number };
}

export type State = Readonly<Record<string, unknown>>;

/** Every operation name that can appear in the change log. */
export type ChangeOperation =
  | WriteOperation
  | 'fault.armed'
  | 'fault.fired'
  | 'fault.disarmed'
  /** A charge voided by a reset, not by a caller: no caller reference, the admin client as the actor. */
  | 'charge.voided'
  | 'admin.reset';

// ---------------------------------------------------------------------------------------------------------------
// Change log
// ---------------------------------------------------------------------------------------------------------------

const CHANGE_COLUMNS = `id, operation, reference, client_ref, request_hash, actor,
  CAST(before_state AS text) AS before_state,
  CAST(after_state AS text) AS after_state,
  ${epochMs('changed_at')} AS changed_at_ms`;

const ChangeRowSchema = z.object({
  id: z.string(),
  operation: z.string(),
  reference: z.string().nullable(),
  client_ref: z.string().nullable(),
  request_hash: z.string().nullable(),
  actor: z.string(),
  before_state: z.string().nullable(),
  after_state: z.string().nullable(),
  changed_at_ms: z.number(),
});

export type ChangeRow = z.infer<typeof ChangeRowSchema>;

const parseState = (text: string | null): unknown => (text === null ? null : JSON.parse(text));

export function toChange(row: ChangeRow): Change {
  return ChangeSchema.parse({
    changeId: row.id,
    time: isoFromMs(row.changed_at_ms),
    operation: row.operation,
    reference: row.reference,
    clientRef: row.client_ref,
    actor: row.actor,
    before: parseState(row.before_state),
    after: parseState(row.after_state),
  });
}

export async function findChangeByClientRef(
  db: Queryable,
  ctx: CallContext,
  clientRef: string,
): Promise<ChangeRow | null> {
  const rows = await queryRows(
    db,
    ChangeRowSchema,
    `SELECT ${CHANGE_COLUMNS} FROM change_log WHERE dataset = :dataset AND client_ref = :client_ref`,
    { dataset: ctx.dataset, client_ref: clientRef },
  );
  return rows[0] ?? null;
}

export interface ListChangesFilter {
  readonly reference: string | undefined;
  readonly sinceLastReset: boolean;
  readonly limit: number;
}

/** The newest `limit` entries that match, oldest first, which is the order a person reads a log in. */
export async function listChanges(
  db: Queryable,
  ctx: CallContext,
  filter: ListChangesFilter,
): Promise<Change[]> {
  // The statement is assembled from these constants only; every value travels as a parameter.
  const byReference = filter.reference === undefined ? '' : 'AND reference = :reference';
  const afterReset = filter.sinceLastReset
    ? `AND seq >= COALESCE(
         (SELECT max(seq) FROM change_log WHERE dataset = :dataset AND operation = 'admin.reset'), 0)`
    : '';
  const rows = await queryRows(
    db,
    ChangeRowSchema,
    `SELECT ${CHANGE_COLUMNS} FROM change_log
      WHERE dataset = :dataset ${byReference} ${afterReset}
      ORDER BY seq DESC LIMIT :limit`,
    {
      dataset: ctx.dataset,
      limit: filter.limit,
      ...(filter.reference === undefined ? {} : { reference: filter.reference }),
    },
  );
  return rows.reverse().map(toChange);
}

const sortKeys = (_key: string, value: unknown): unknown =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : value;

/** A fingerprint of a request, so that a reused idempotency key with a different request can be told apart. */
export function requestHash(operation: WriteOperation, request: State): string {
  return createHash('sha256').update(JSON.stringify({ operation, request }, sortKeys)).digest('hex');
}

export interface ChangeInput {
  readonly operation: ChangeOperation;
  readonly reference: string | null;
  readonly clientRef: string | null;
  readonly requestHash: string | null;
  readonly before: State | null;
  readonly after: State | null;
}

const InsertedChangeSchema = z.object({ id: z.string() });

/**
 * Appends one entry and returns its id. Must run in the transaction of the change it describes.
 *
 * The caller has already looked the reference up, so a conflict here means another transaction committed the
 * same reference in between. `DO NOTHING` turns that into "no row returned" instead of a database error whose
 * shape differs between drivers; throwing then rolls this transaction back, so the reference is applied once.
 */
export async function appendChange(tx: Queryable, ctx: CallContext, change: ChangeInput): Promise<string> {
  const inserted = await queryRows(
    tx,
    InsertedChangeSchema,
    `INSERT INTO change_log
       (dataset, id, operation, reference, client_ref, request_hash, actor, before_state, after_state)
     VALUES
       (:dataset, :id, :operation, :reference, :client_ref, :request_hash, :actor,
        CAST(:before_state AS jsonb), CAST(:after_state AS jsonb))
     ON CONFLICT (dataset, client_ref) DO NOTHING
     RETURNING id`,
    {
      dataset: ctx.dataset,
      id: ctx.newId('log'),
      operation: change.operation,
      reference: change.reference,
      client_ref: change.clientRef,
      request_hash: change.requestHash,
      actor: ctx.actor,
      before_state: change.before === null ? null : JSON.stringify(change.before),
      after_state: change.after === null ? null : JSON.stringify(change.after),
    },
  );
  const row = inserted[0];
  if (row === undefined) {
    throw conflict(
      'CLIENT_REF_ALREADY_USED',
      'Another request with this reference was committed at the same time. Look it up with findChange.',
    );
  }
  return row.id;
}

// ---------------------------------------------------------------------------------------------------------------
// Shipment lock
// ---------------------------------------------------------------------------------------------------------------

const ShipmentStatusRowSchema = z.object({ status: ShipmentStatusSchema });

/**
 * Locks the shipment row for the rest of the transaction and returns its status. Every write on a shipment
 * starts here, so two writes on one shipment run one after the other: a duplicate request waits, then finds
 * the first one's change-log entry instead of racing it.
 */
export async function lockShipment(
  tx: Queryable,
  ctx: CallContext,
  reference: string,
): Promise<ShipmentStatus> {
  const rows = await queryRows(
    tx,
    ShipmentStatusRowSchema,
    'SELECT status FROM shipments WHERE dataset = :dataset AND reference = :reference FOR UPDATE',
    { dataset: ctx.dataset, reference },
  );
  const row = rows[0];
  if (row === undefined) throw notFound('SHIPMENT_NOT_FOUND', `Shipment ${reference} does not exist.`);
  return row.status;
}

export function assertNotCancelled(status: ShipmentStatus, reference: string): void {
  if (status === 'CANCELLED') {
    throw conflict('SHIPMENT_CANCELLED', `Shipment ${reference} is cancelled and cannot be changed.`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Writes and the fault switch
// ---------------------------------------------------------------------------------------------------------------

export type WriteOutcome<T> =
  | { readonly applied: true; readonly status: 200 | 201; readonly body: T; readonly reference: string }
  /** An idempotent replay: nothing was written, the original result is returned. */
  | { readonly applied: false; readonly body: T };

const FiredFaultSchema = z.object({ mode: z.string(), remaining: z.number(), delay_ms: z.number() });

/**
 * Uses up one armed fault for `operation`, if there is one, inside the write's own transaction. A write that
 * fails and rolls back therefore leaves the fault armed, and the row lock taken by the UPDATE means two
 * concurrent writes cannot both use the last one. Firing, and disarming when the count reaches zero, are
 * themselves change-log entries.
 */
async function consumeFault(
  tx: Queryable,
  ctx: CallContext,
  operation: WriteOperation,
  reference: string,
): Promise<{ delayMs: number } | undefined> {
  const fired = await queryRows(
    tx,
    FiredFaultSchema,
    `UPDATE faults SET remaining = remaining - 1, updated_at = now()
      WHERE dataset = :dataset AND operation = :operation AND remaining > 0
      RETURNING mode, remaining, delay_ms`,
    { dataset: ctx.dataset, operation },
  );
  const fault = fired[0];
  if (fault === undefined) return undefined;

  const state = (remaining: number): State => ({
    operation,
    mode: fault.mode,
    remaining,
    delayMs: fault.delay_ms,
  });
  await appendChange(tx, ctx, {
    operation: 'fault.fired',
    reference,
    clientRef: null,
    requestHash: null,
    before: state(fault.remaining + 1),
    after: state(fault.remaining),
  });
  if (fault.remaining === 0) {
    await appendChange(tx, ctx, {
      operation: 'fault.disarmed',
      reference,
      clientRef: null,
      requestHash: null,
      before: null,
      after: state(0),
    });
  }
  return { delayMs: fault.delay_ms };
}

/**
 * Runs one write in one transaction: the change, its change-log entry and, when a fault is armed for the
 * operation, the use of that fault. Only a write that applied something can fire a fault, because the point of
 * the fault is a committed change whose response is lost.
 */
export async function runWrite<T>(
  db: Db,
  ctx: CallContext,
  operation: WriteOperation,
  work: (tx: Queryable) => Promise<WriteOutcome<T>>,
): Promise<OperationResult<T>> {
  return db.transaction(async (tx) => {
    const outcome = await work(tx);
    if (!outcome.applied) return { status: 200, body: outcome.body };
    const fault = await consumeFault(tx, ctx, operation, outcome.reference);
    return {
      status: outcome.status,
      body: outcome.body,
      ...(fault === undefined ? {} : { dropResponse: fault }),
    };
  });
}
