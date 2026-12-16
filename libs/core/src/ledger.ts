import {
  type Action,
  type DurableCounter,
  type DurableLimit,
  type Environment,
  type ErrorCode,
  type IdempotencyKey,
  isPlatformError,
  type Lane,
  LEDGER_RETENTION_DAYS,
  type LedgerEntry,
  LedgerEntrySchema,
  type LedgerState,
  type McpToolName,
  PlatformError,
  type RunId,
  type Sha256Hex,
  type StepId,
  type TenantId,
  type ToolDescriptor,
} from '@bosun/contracts';
import { actionHash, monetaryAmount } from './action.ts';
import { type Clock, epochSeconds, isoNow } from './ports.ts';
import { describeError } from './step-errors.ts';

/**
 * The idempotency ledger protocol (§6.3, §6.5, TD-07) as a decision machine over a store port.
 *
 * The request interceptor calls `beginCall` before a write may reach its target and `completeCall` when the
 * response comes back; the executor calls `resolveReconcile` after a reconcile read or a person's finding.
 * Each function reads, decides and makes at most a few conditional writes, so any of them can run twice, or
 * concurrently with itself, and the outcome is the same as running once.
 *
 * Two properties hold for every interleaving of deliveries, crashes and lost responses, and the tests check
 * them by simulation:
 * - a call reaches a target that does not deduplicate only when no earlier attempt under the same key can
 *   have landed, so there is at most one effect per key;
 * - a write whose outcome is not known is never sent again on a guess. It is sent again only to a target
 *   that deduplicates on the key; otherwise it is looked up, or parked for a person.
 *
 * One assumption is the caller's to keep: `inFlightSeconds` must be longer than the longest time from the
 * start of the invocation that reserves an entry to the moment its call can no longer land, that is the
 * invocation's own time-out plus the target's. Inside that window a reserved entry is treated as in flight
 * and nothing is decided about it.
 */

// --- Store port -------------------------------------------------------------------------------------

export interface LedgerKey {
  readonly tenantId: TenantId;
  readonly environment: Environment;
  readonly idempotencyKey: IdempotencyKey;
}

export interface CounterRef {
  readonly tenantId: TenantId;
  readonly environment: Environment;
  readonly runId: RunId;
  readonly tool: McpToolName;
}

export interface CounterReservation {
  readonly ref: CounterRef;
  /** Identifies the reservation, so that reserving twice counts once. The idempotency key of the call. */
  readonly reservationId: string;
  /** Calls to add. */
  readonly count: number;
  /** Minor units to add. 0 for a tool that moves no money. */
  readonly sumMinor: number;
  /** The update is refused if it would take the counter above either bound. Empty means no bound. */
  readonly limit: DurableLimit;
  readonly at: string;
  readonly expiresAt: number;
}

/**
 * The ledger table, with the semantics of DynamoDB conditional writes. Every method is atomic. An
 * implementation throws only when the store cannot be reached; a condition that does not hold is a return
 * value, never an exception.
 */
export interface LedgerStore {
  /** A strongly consistent read. */
  getEntry(key: LedgerKey): Promise<LedgerEntry | undefined>;
  /** `PutItem` with `attribute_not_exists`. False when an entry already exists under the key. */
  putEntryIfAbsent(entry: LedgerEntry): Promise<boolean>;
  /**
   * `PutItem` on the condition that the stored entry is in one of `expected.states` and has made
   * `expected.attempts` attempts. False when the condition does not hold.
   */
  replaceEntryIf(
    next: LedgerEntry,
    expected: { readonly states: readonly LedgerState[]; readonly attempts: number },
  ): Promise<boolean>;
  getCounter(ref: CounterRef): Promise<DurableCounter | undefined>;
  /**
   * One transaction: record the reservation if it is not there yet, and add to the counter on the condition
   * that neither limit is passed. A reservation that is already recorded changes nothing.
   */
  reserveCounter(
    reservation: CounterReservation,
  ): Promise<'reserved' | 'already_reserved' | 'limit_exceeded'>;
  /**
   * One transaction: remove the reservation if it is there, and take its amounts off the counter. With
   * `ifEntry`, the transaction also checks that the ledger entry is still in that state with that many
   * attempts, and changes nothing (`entry_changed`) when it is not.
   */
  releaseCounter(release: {
    readonly ref: CounterRef;
    readonly reservationId: string;
    readonly at: string;
    readonly ifEntry?: { readonly key: LedgerKey; readonly state: LedgerState; readonly attempts: number };
  }): Promise<'released' | 'not_reserved' | 'entry_changed'>;
}

// --- Durable limits ---------------------------------------------------------------------------------

export interface LimitRequest {
  readonly ref: CounterRef;
  readonly reservationId: string;
  /** The amount the call moves, for a monetary tool. */
  readonly amountMinor?: number;
  /** The run's limit for the tool, from the signed run context. */
  readonly limit?: DurableLimit;
  /**
   * False in the `approved` lane: the approval is the authority to pass the limit, and the call is still
   * counted, so later calls without an approval see the true total.
   */
  readonly enforce: boolean;
}

export type LimitDecision =
  | { readonly ok: true; readonly fresh: boolean }
  | { readonly ok: false; readonly reason: 'limit_exceeded'; readonly limit: DurableLimit };

const SECONDS_PER_DAY = 86_400;

/**
 * Reserves a call's share of the run's durable limit before the call is let through. The reservation is
 * held under the call's idempotency key, so a repeated delivery does not count twice, and a limit cannot be
 * overshot by concurrent calls: the store adds and checks in one conditional update.
 */
export async function checkAndReserveLimit(
  store: LedgerStore,
  clock: Clock,
  request: LimitRequest,
): Promise<LimitDecision> {
  const limit = request.enforce ? (request.limit ?? {}) : {};
  const outcome = await store.reserveCounter({
    ref: request.ref,
    reservationId: request.reservationId,
    count: 1,
    sumMinor: request.amountMinor ?? 0,
    limit,
    at: isoNow(clock),
    expiresAt: epochSeconds(clock) + LEDGER_RETENTION_DAYS.stepKey * SECONDS_PER_DAY,
  });
  if (outcome === 'limit_exceeded') return { ok: false, reason: 'limit_exceeded', limit };
  return { ok: true, fresh: outcome === 'reserved' };
}

/**
 * Settles a reservation once the call's outcome is known. A definite failure gives the share back; a commit
 * keeps it; an unknown outcome keeps it too, because the money may have moved.
 *
 * `failedEntry` names the ledger entry the failure closed. The share is then given back only while that
 * entry is still closed by the same attempt: once a new attempt has claimed the entry, the share is that
 * attempt's, and taking it away would let the run pass its limit while the new attempt is on its way.
 */
export async function settleLimit(
  store: LedgerStore,
  clock: Clock,
  settlement: {
    readonly ref: CounterRef;
    readonly reservationId: string;
    readonly outcome: 'committed' | 'failed_definite' | 'unknown';
    readonly failedEntry?: { readonly key: LedgerKey; readonly attempts: number };
  },
): Promise<'released' | 'kept'> {
  if (settlement.outcome !== 'failed_definite') return 'kept';
  const { failedEntry } = settlement;
  const outcome = await store.releaseCounter({
    ref: settlement.ref,
    reservationId: settlement.reservationId,
    at: isoNow(clock),
    ...(failedEntry === undefined
      ? {}
      : { ifEntry: { key: failedEntry.key, state: 'FAILED_DEFINITE', attempts: failedEntry.attempts } }),
  });
  return outcome === 'released' ? 'released' : 'kept';
}

// --- Begin ------------------------------------------------------------------------------------------

/** Longest time a dispatched call may still land, by default: twice the default tool time-out of 60 s. */
export const DEFAULT_IN_FLIGHT_SECONDS = 120;

export interface BeginCallRequest {
  /** The canonical action, with the platform's key already written into the tool's key argument. */
  readonly action: Action;
  readonly tool: ToolDescriptor;
  readonly runId: RunId;
  readonly stepId: StepId;
  readonly lane: Lane;
  /** The run's durable limit for this tool, from the run context. */
  readonly limit?: DurableLimit;
  readonly inFlightSeconds?: number;
  /** Retention counts from here when given (the run's deadline), otherwise from now. */
  readonly retainFrom?: number;
}

export type RejectReason =
  /** The key was used before with a different action. */
  | 'idempotency_conflict'
  /** The run's durable limit for the tool would be passed. */
  | 'limit_exceeded'
  /** An earlier attempt may still be on its way to the target. */
  | 'in_flight'
  /** Other invocations kept changing the entry. */
  | 'contention'
  /** The call itself is not usable: a monetary call without a readable amount, a mismatched descriptor. */
  | 'invalid_call'
  /** The ledger could not be read or written. A write without a reservation could be duplicated. */
  | 'store_unavailable';

export type BeginDecision =
  /** The key is reserved for this attempt: send the call. */
  | { readonly kind: 'proceed'; readonly entry: LedgerEntry }
  /** The write is already committed: answer with the recorded result and do not call the target. */
  | { readonly kind: 'replay'; readonly entry: LedgerEntry; readonly resultRef: string }
  /** An earlier attempt may have landed and the target deduplicates on the key: send it again, same key. */
  | { readonly kind: 'reconcile'; readonly method: 'resend'; readonly entry: LedgerEntry }
  /** An earlier attempt may have landed: do not send; run the reconcile read and call `resolveReconcile`. */
  | {
      readonly kind: 'reconcile';
      readonly method: 'lookup';
      readonly entry: LedgerEntry;
      readonly reconcile: { readonly tool: McpToolName; readonly keyArgument: string };
    }
  /** An earlier attempt may have landed and nothing can tell: do not send; a person reconciles. */
  | { readonly kind: 'reconcile'; readonly method: 'manual'; readonly entry: LedgerEntry }
  /** Deny the call. */
  | { readonly kind: 'reject'; readonly reason: RejectReason; readonly message: string };

/** True for the two decisions that let the call through to its target. */
export function mayDispatch(decision: BeginDecision): boolean {
  return decision.kind === 'proceed' || (decision.kind === 'reconcile' && decision.method === 'resend');
}

const REJECT_CODES: Readonly<Record<RejectReason, ErrorCode>> = {
  idempotency_conflict: 'idempotency_conflict',
  limit_exceeded: 'policy_denied',
  // Nothing was sent by this attempt, so a later attempt may try again; it will reconcile, not resend blind.
  in_flight: 'reconcile_required',
  contention: 'reconcile_required',
  invalid_call: 'validation',
  store_unavailable: 'upstream_timeout',
};

/** The error to answer the caller with when the call was not let through, or `undefined` when it was. */
export function beginDecisionError(decision: BeginDecision): PlatformError | undefined {
  switch (decision.kind) {
    case 'proceed':
    case 'replay':
      return undefined;
    case 'reconcile':
      if (decision.method === 'resend') return undefined;
      return decision.method === 'lookup'
        ? new PlatformError('reconcile_required', 'An earlier attempt of this write may have landed.')
        : new PlatformError(
            'tool_outcome_unknown',
            'The outcome of an earlier attempt of this write is not known.',
          );
    case 'reject':
      return new PlatformError(REJECT_CODES[decision.reason], decision.message);
  }
}

function retentionSeconds(key: IdempotencyKey): number {
  const days = key.startsWith('biz:') ? LEDGER_RETENTION_DAYS.businessKey : LEDGER_RETENTION_DAYS.stepKey;
  return days * SECONDS_PER_DAY;
}

function reject(reason: RejectReason, message: string): BeginDecision {
  return { kind: 'reject', reason, message };
}

/** How often a decision is retried when a conditional write loses to a concurrent invocation. */
const MAX_ROUNDS = 4;

/**
 * Decides whether a write may be sent. Never throws: a store failure is a rejection, because a write that is
 * sent without a reservation could be duplicated (§10.2, ledger unavailable).
 */
export async function beginCall(
  store: LedgerStore,
  clock: Clock,
  request: BeginCallRequest,
): Promise<BeginDecision> {
  try {
    return await decideBegin(store, clock, request);
  } catch (thrown) {
    if (isPlatformError(thrown, 'validation') || isPlatformError(thrown, 'internal')) {
      return reject('invalid_call', thrown.message);
    }
    return reject('store_unavailable', `The ledger is not available: ${describeError(thrown)}`);
  }
}

async function decideBegin(
  store: LedgerStore,
  clock: Clock,
  request: BeginCallRequest,
): Promise<BeginDecision> {
  const { action, tool, runId, stepId, lane } = request;
  if (action.tool !== tool.mcpName) {
    throw new PlatformError('internal', 'The action and the tool descriptor name different tools.');
  }
  const hash = actionHash(action);
  const key: LedgerKey = {
    tenantId: action.tenantId,
    environment: action.environment,
    idempotencyKey: action.idempotencyKey,
  };
  const amount = monetaryAmount(tool, action.input);
  const reserveLimit = (): Promise<LimitDecision> =>
    checkAndReserveLimit(store, clock, {
      ref: { tenantId: key.tenantId, environment: key.environment, runId, tool: tool.mcpName },
      reservationId: key.idempotencyKey,
      ...(amount === undefined ? {} : { amountMinor: amount.amountMinor }),
      ...(request.limit === undefined ? {} : { limit: request.limit }),
      enforce: lane !== 'approved',
    });
  const overLimit = (): BeginDecision =>
    reject('limit_exceeded', `The run's limit for ${tool.mcpName} would be passed.`);
  const inFlightMs = (request.inFlightSeconds ?? DEFAULT_IN_FLIGHT_SECONDS) * 1000;

  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const now = isoNow(clock);
    const entry = await store.getEntry(key);

    if (entry === undefined) {
      // The share of the limit is reserved before the entry exists, so no entry ever permits a dispatch
      // that the counter has not seen. A crash in between leaves a reservation the next attempt reuses.
      if (!(await reserveLimit()).ok) return overLimit();
      const created = LedgerEntrySchema.parse({
        ...key,
        actionHash: hash,
        state: 'RESERVED',
        attempts: 1,
        runId,
        stepId,
        tool: tool.mcpName,
        lane,
        createdAt: now,
        updatedAt: now,
        expiresAt: (request.retainFrom ?? epochSeconds(clock)) + retentionSeconds(key.idempotencyKey),
      });
      if (await store.putEntryIfAbsent(created)) return { kind: 'proceed', entry: created };
      continue;
    }

    if (entry.actionHash !== hash) {
      return reject('idempotency_conflict', 'The idempotency key was already used with a different action.');
    }

    switch (entry.state) {
      case 'COMMITTED':
        if (entry.resultRef === undefined)
          throw new PlatformError('internal', 'A committed entry has no result.');
        return { kind: 'replay', entry, resultRef: entry.resultRef };

      case 'FAILED_DEFINITE': {
        // The target rejected the earlier attempt before any effect, so this one starts afresh: it resends
        // nothing that may have landed.
        if (!(await reserveLimit()).ok) return overLimit();
        const { failure: _failure, resendOf: _resendOf, ...rest } = entry;
        const next: LedgerEntry = {
          ...rest,
          state: 'RESERVED',
          attempts: entry.attempts + 1,
          lane,
          updatedAt: now,
        };
        if (!(await store.replaceEntryIf(next, { states: ['FAILED_DEFINITE'], attempts: entry.attempts }))) {
          continue;
        }
        // The failed attempt gives its share back only while the entry is still closed. If that release
        // ran between the reservation above and the claim, the share is gone again, so it is reserved once
        // more now that the claim stops any further release. Nothing is sent before this holds.
        if (!(await reserveLimit()).ok) {
          const closed: LedgerEntry = { ...entry, attempts: next.attempts, updatedAt: now };
          await store.replaceEntryIf(closed, { states: ['RESERVED'], attempts: next.attempts });
          return overLimit();
        }
        return { kind: 'proceed', entry: next };
      }

      case 'RESERVED': {
        if (clock.now().getTime() - Date.parse(entry.updatedAt) < inFlightMs) {
          return reject('in_flight', 'An earlier attempt of this write may still be in flight.');
        }
        if (tool.idempotency.mode === 'native') {
          // Safe to send again: the target answers a repeated key with the first result.
          if (!(await reserveLimit()).ok) return overLimit();
          const next: LedgerEntry = {
            ...entry,
            attempts: entry.attempts + 1,
            lane,
            updatedAt: now,
            resendOf: 'RESERVED',
          };
          if (await store.replaceEntryIf(next, { states: ['RESERVED'], attempts: entry.attempts })) {
            return { kind: 'reconcile', method: 'resend', entry: next };
          }
          continue;
        }
        if (tool.idempotency.mode === 'lookup' && tool.reconcile !== undefined) {
          return { kind: 'reconcile', method: 'lookup', entry, reconcile: tool.reconcile };
        }
        // Nothing can establish whether the earlier attempt landed. It is not sent again.
        const next: LedgerEntry = { ...entry, state: 'UNKNOWN', updatedAt: now };
        if (await store.replaceEntryIf(next, { states: ['RESERVED'], attempts: entry.attempts })) {
          return { kind: 'reconcile', method: 'manual', entry: next };
        }
        continue;
      }

      case 'UNKNOWN':
        if (tool.idempotency.mode === 'native') {
          // Parked when an earlier run attempt gave up. The target still answers a repeated key with the
          // first result, so once nothing can be in flight the call is resent under the same key, as for a
          // reserved entry. A person is needed only where nothing can establish the outcome.
          if (clock.now().getTime() - Date.parse(entry.updatedAt) < inFlightMs) {
            return reject('in_flight', 'An earlier attempt of this write may still be in flight.');
          }
          if (!(await reserveLimit()).ok) return overLimit();
          const next: LedgerEntry = {
            ...entry,
            state: 'RESERVED',
            attempts: entry.attempts + 1,
            lane,
            updatedAt: now,
            resendOf: 'UNKNOWN',
          };
          if (await store.replaceEntryIf(next, { states: ['UNKNOWN'], attempts: entry.attempts })) {
            return { kind: 'reconcile', method: 'resend', entry: next };
          }
          continue;
        }
        if (tool.idempotency.mode === 'lookup' && tool.reconcile !== undefined) {
          // An entry can be parked while its call is still on the way. A read that ran now could miss a
          // write that lands a moment later, so the read waits for the same window as a reserved entry.
          if (clock.now().getTime() - Date.parse(entry.updatedAt) < inFlightMs) {
            return reject('in_flight', 'An earlier attempt of this write may still be in flight.');
          }
          return { kind: 'reconcile', method: 'lookup', entry, reconcile: tool.reconcile };
        }
        return { kind: 'reconcile', method: 'manual', entry };
    }
  }
  return reject('contention', 'The ledger entry kept changing; nothing was sent.');
}

// --- Complete ---------------------------------------------------------------------------------------

/**
 * What a tool response says about the effect.
 * - `success`: the target did it.
 * - `definite_failure`: the target did not do it and said so.
 * - `unknown`: the call left and nothing tells whether it landed.
 */
export type ToolResponseClass = 'success' | 'definite_failure' | 'unknown';

/**
 * Classifies what came back from a call. Only a clear answer from the target is `success` or
 * `definite_failure`; a time-out, a 5xx, a 408 and an error without a status are `unknown`, because the
 * target may have acted before it failed to say so.
 */
export function classifyToolResponse(response: {
  /** False when the call was stopped before the target, by policy or by the interceptor. */
  readonly dispatched: boolean;
  readonly timedOut?: boolean;
  /** HTTP status of the target, when the gateway passes it on. */
  readonly targetStatus?: number;
  /** `isError` of the MCP result. */
  readonly isError?: boolean;
}): ToolResponseClass {
  if (!response.dispatched) return 'definite_failure';
  if (response.timedOut === true) return 'unknown';
  const status = response.targetStatus;
  if (status === undefined) return response.isError === true ? 'unknown' : 'success';
  if (status >= 200 && status < 300) return response.isError === true ? 'unknown' : 'success';
  if (status >= 400 && status < 500 && status !== 408) return 'definite_failure';
  return 'unknown';
}

export interface CompleteCallRequest {
  readonly key: LedgerKey;
  readonly actionHash: Sha256Hex;
  /**
   * `attempts` of the entry `beginCall` answered with: which attempt this response belongs to. A failure or
   * a time-out says nothing about a later attempt, so it is ignored once the entry has moved on. Without
   * this, a late rejection of the first attempt could close the entry while the second is on its way to the
   * target, and a third would then be sent.
   */
  readonly attempt: number;
  readonly tool: ToolDescriptor;
  readonly response: ToolResponseClass;
  /** Object key of the recorded result. Required for `success`. */
  readonly resultRef?: string;
  /** Why the target rejected the call. For `definite_failure`. */
  readonly failure?: { readonly code: ErrorCode; readonly message: string };
  /** The amount the call moved, to keep the durable counter right when a late success revives an entry. */
  readonly amountMinor?: number;
}

export type CompleteResult =
  /** The entry is `COMMITTED`. `resultRef` is the first one recorded, which a duplicate must also answer with. */
  | { readonly outcome: 'committed'; readonly entry: LedgerEntry; readonly resultRef: string }
  /** The entry is `FAILED_DEFINITE` and its share of the limit was given back. A retry may reserve again. */
  | { readonly outcome: 'failed_definite'; readonly entry: LedgerEntry }
  /** The outcome is not established. `next` says how the following attempt will settle it. */
  | {
      readonly outcome: 'unknown';
      readonly entry: LedgerEntry;
      readonly next: 'resend' | 'lookup' | 'manual';
    }
  /**
   * Nothing was changed: there is no entry, it belongs to another action, it was already settled, or the
   * response is of an attempt the entry has moved on from.
   */
  | {
      readonly outcome: 'ignored';
      readonly reason: 'no_entry' | 'other_action' | 'already_settled' | 'stale_attempt';
    };

/**
 * How to settle the attempt `entry` describes when the call was refused before it reached the target, by the
 * policy engine's denial or by its refusal of the policy session. The refusal proves only that this attempt
 * was not sent. For a first attempt, or one after a definite failure, nothing earlier can have landed, so the
 * write failed definitely and its share of the limit goes back. For an attempt that resent an open outcome
 * (`resendOf`), an earlier attempt may have landed: closing the entry would give back the share of an effect
 * that may exist and make a later resend count it again. The outcome stays open, share kept, so the next
 * attempt resends under the same key or the run parks it (`markUnknown`).
 */
export function refusedAttemptClass(entry: LedgerEntry): 'definite_failure' | 'unknown' {
  return entry.resendOf === undefined ? 'definite_failure' : 'unknown';
}

/**
 * The `reason` the response interceptor answers with, beside `reconcile_required`, when the policy engine denied
 * a resend of an open write (`refusedAttemptClass` gave `unknown`): the gateway refused this attempt, and the
 * write's outcome stays open. The executor reads it to record the attempt as denied with its outcome unknown.
 */
export const RESEND_DENIED_REASON = 'ledger.resend_denied';

function counterRef(entry: LedgerEntry): CounterRef {
  return { tenantId: entry.tenantId, environment: entry.environment, runId: entry.runId, tool: entry.tool };
}

function nextStep(tool: ToolDescriptor): 'resend' | 'lookup' | 'manual' {
  if (tool.idempotency.mode === 'native') return 'resend';
  return tool.idempotency.mode === 'lookup' && tool.reconcile !== undefined ? 'lookup' : 'manual';
}

/**
 * Records the outcome of a dispatched call. Throws only when the store cannot be reached; that is safe
 * either way (§10.2): the entry stays `RESERVED` and the next attempt reconciles it.
 */
export async function completeCall(
  store: LedgerStore,
  clock: Clock,
  request: CompleteCallRequest,
): Promise<CompleteResult> {
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const entry = await store.getEntry(request.key);
    if (entry === undefined) return { outcome: 'ignored', reason: 'no_entry' };
    if (entry.actionHash !== request.actionHash) return { outcome: 'ignored', reason: 'other_action' };
    const now = isoNow(clock);

    if (request.response === 'success') {
      if (entry.state === 'COMMITTED' && entry.resultRef !== undefined) {
        return { outcome: 'committed', entry, resultRef: entry.resultRef };
      }
      if (request.resultRef === undefined) {
        throw new PlatformError('internal', 'A successful call needs a result reference to commit.');
      }
      // A success is the truth about the effect whatever the entry says, so it also revives an entry that a
      // late rejection or a negative reconcile read had closed.
      const { failure: _failure, ...rest } = entry;
      const next: LedgerEntry = { ...rest, state: 'COMMITTED', resultRef: request.resultRef, updatedAt: now };
      const from: readonly LedgerState[] = ['RESERVED', 'UNKNOWN', 'FAILED_DEFINITE'];
      if (!(await store.replaceEntryIf(next, { states: from, attempts: entry.attempts }))) continue;
      // A committed write always holds its share of the limit. The reservation is normally there already
      // and this changes nothing; it is missing when the entry had been closed as failed and its share
      // given back before this success arrived.
      await checkAndReserveLimit(store, clock, {
        ref: counterRef(entry),
        reservationId: entry.idempotencyKey,
        ...(request.amountMinor === undefined ? {} : { amountMinor: request.amountMinor }),
        enforce: false,
      });
      return { outcome: 'committed', entry: next, resultRef: request.resultRef };
    }

    if (entry.state === 'COMMITTED' || entry.state === 'FAILED_DEFINITE') {
      return { outcome: 'ignored', reason: 'already_settled' };
    }
    if (entry.attempts !== request.attempt) return { outcome: 'ignored', reason: 'stale_attempt' };

    if (request.response === 'definite_failure') {
      const next: LedgerEntry = {
        ...entry,
        state: 'FAILED_DEFINITE',
        failure: request.failure ?? { code: 'tool_failed', message: 'The target rejected the call.' },
        updatedAt: now,
      };
      if (!(await store.replaceEntryIf(next, { states: ['RESERVED', 'UNKNOWN'], attempts: entry.attempts })))
        continue;
      await settleLimit(store, clock, {
        ref: counterRef(entry),
        reservationId: entry.idempotencyKey,
        outcome: 'failed_definite',
        failedEntry: { key: request.key, attempts: entry.attempts },
      });
      return { outcome: 'failed_definite', entry: next };
    }

    const next = nextStep(request.tool);
    if (entry.state === 'UNKNOWN' || next !== 'manual') return { outcome: 'unknown', entry, next };
    // No key to resend under and no read to look it up with: only a person can settle this entry.
    const parked: LedgerEntry = { ...entry, state: 'UNKNOWN', updatedAt: now };
    if (await store.replaceEntryIf(parked, { states: ['RESERVED'], attempts: entry.attempts })) {
      return { outcome: 'unknown', entry: parked, next };
    }
  }
  throw new PlatformError(
    'upstream_timeout',
    'The ledger entry kept changing; its outcome was not recorded.',
  );
}

// --- Reconcile --------------------------------------------------------------------------------------

/** What a reconcile read, or a person, established about a write whose outcome was open. */
export type ReconcileFinding =
  /** The change exists in the target. */
  | { readonly kind: 'applied'; readonly resultRef: string }
  /** The change does not exist, and no attempt is still in flight. */
  | { readonly kind: 'not_applied' }
  /** The read failed or was ambiguous. */
  | { readonly kind: 'inconclusive' };

/**
 * Settles an entry that `beginCall` answered with `reconcile`. `applied` commits it, so the next attempt
 * replays the recorded result; `not_applied` closes it as a definite failure, so the next attempt may send
 * the call; `inconclusive` changes nothing and the following attempt reconciles again.
 *
 * `not_applied` must come from a read that `beginCall` asked for, or from a person: `beginCall` asks only
 * once the in-flight window has passed, which is what makes "not there" mean "will not be there".
 */
export async function resolveReconcile(
  store: LedgerStore,
  clock: Clock,
  request: {
    readonly key: LedgerKey;
    readonly actionHash: Sha256Hex;
    /** `attempts` of the entry the reconcile decision carried. A finding about an older attempt is ignored. */
    readonly attempt: number;
    readonly tool: ToolDescriptor;
    readonly finding: ReconcileFinding;
    readonly amountMinor?: number;
  },
): Promise<CompleteResult> {
  const { key, tool, finding } = request;
  const base = {
    key,
    actionHash: request.actionHash,
    attempt: request.attempt,
    tool,
    ...(request.amountMinor === undefined ? {} : { amountMinor: request.amountMinor }),
  };
  switch (finding.kind) {
    case 'applied':
      return completeCall(store, clock, { ...base, response: 'success', resultRef: finding.resultRef });
    case 'not_applied':
      return completeCall(store, clock, {
        ...base,
        response: 'definite_failure',
        failure: { code: 'tool_failed', message: 'The reconcile read found that the write did not land.' },
      });
    case 'inconclusive': {
      const entry = await store.getEntry(key);
      if (entry === undefined) return { outcome: 'ignored', reason: 'no_entry' };
      if (entry.actionHash !== request.actionHash) return { outcome: 'ignored', reason: 'other_action' };
      if (entry.state === 'COMMITTED' || entry.state === 'FAILED_DEFINITE') {
        return { outcome: 'ignored', reason: 'already_settled' };
      }
      return { outcome: 'unknown', entry, next: nextStep(tool) };
    }
  }
}

/**
 * Parks an open entry for a person, when the caller gives up reconciling it (the last attempt of a step whose
 * reconcile read keeps failing). The compensation chain skips an entry that is not `COMMITTED`, so an open
 * write must not be left looking merely reserved when the run fails.
 */
export async function markUnknown(
  store: LedgerStore,
  clock: Clock,
  request: { readonly key: LedgerKey; readonly actionHash: Sha256Hex },
): Promise<LedgerEntry | undefined> {
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const entry = await store.getEntry(request.key);
    if (entry === undefined || entry.actionHash !== request.actionHash || entry.state !== 'RESERVED')
      return entry;
    const next: LedgerEntry = { ...entry, state: 'UNKNOWN', updatedAt: isoNow(clock) };
    if (await store.replaceEntryIf(next, { states: ['RESERVED'], attempts: entry.attempts })) return next;
  }
  throw new PlatformError('upstream_timeout', 'The ledger entry kept changing; it was not parked.');
}
