import type { Action, JsonObject, LedgerEntry, RunId, ToolDescriptor } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import {
  actionHash,
  type BeginDecision,
  beginCall,
  beginDecisionError,
  buildAction,
  checkAndReserveLimit,
  classifyToolResponse,
  completeCall,
  DEFAULT_IN_FLIGHT_SECONDS,
  deriveIdempotencyKey,
  type LedgerKey,
  markUnknown,
  mayDispatch,
  refusedAttemptClass,
  resolveReconcile,
  settleLimit,
} from '../src/index.ts';
import { FakeClock } from './support/fakes.ts';
import {
  CONNECTION_ID,
  CORRECT_WEIGHT,
  OTHER_RUN_ID,
  POST_FEES,
  RUN_ID,
  TENANT,
  tool,
} from './support/fixtures.ts';
import { MemoryLedgerStore } from './support/memory-ledger-store.ts';

const postCharge = tool('tms___postCharge');
const correctWeight = tool('tms___correctWeight');
const postMessage = tool('slack___postMessage');

function chargeAction(containerNo = 'MSKU1234565', amountMinor = 18000): Action {
  const input = {
    reference: 'HF-SEA-10023',
    containerNo,
    chargeType: 'REWEIGH_FEE',
    amountMinor,
    currency: 'EUR',
  };
  const idempotencyKey = deriveIdempotencyKey({
    tenantId: TENANT,
    environment: 'test',
    runId: RUN_ID,
    stepId: POST_FEES,
    business: { tool: postCharge.mcpName, fields: ['reference', 'containerNo', 'chargeType'], input },
  });
  return buildAction({
    tenantId: TENANT,
    environment: 'test',
    tool: postCharge,
    input,
    idempotencyKey,
    connectionId: CONNECTION_ID,
  });
}

function stepAction(descriptor: ToolDescriptor, input: JsonObject, itemKey = 'a'): Action {
  const idempotencyKey = deriveIdempotencyKey({
    tenantId: TENANT,
    environment: 'test',
    runId: RUN_ID,
    stepId: CORRECT_WEIGHT,
    itemKey,
  });
  return buildAction({
    tenantId: TENANT,
    environment: 'test',
    tool: descriptor,
    input,
    idempotencyKey,
    connectionId: CONNECTION_ID,
  });
}

const weightAction = () =>
  stepAction(correctWeight, {
    reference: 'HF-SEA-10023',
    containerNo: 'MSKU1234565',
    declaredKg: 20000,
    correctedKg: 21500,
  });
const messageAction = () => stepAction(postMessage, { channel: 'ocean-import', text: 'Handled' });

const keyOf = (action: Action): LedgerKey => ({
  tenantId: action.tenantId,
  environment: action.environment,
  idempotencyKey: action.idempotencyKey,
});

function setup() {
  const store = new MemoryLedgerStore();
  const clock = new FakeClock();
  const begin = (
    action: Action,
    descriptor: ToolDescriptor,
    extra: { lane?: 'step' | 'approved'; limit?: { sumMinor?: number; count?: number }; runId?: RunId } = {},
  ) =>
    beginCall(store, clock, {
      action,
      tool: descriptor,
      runId: extra.runId ?? RUN_ID,
      stepId: POST_FEES,
      lane: extra.lane ?? 'step',
      ...(extra.limit === undefined ? {} : { limit: extra.limit }),
    });
  const complete = (
    action: Action,
    descriptor: ToolDescriptor,
    attempt: number,
    response: 'success' | 'definite_failure' | 'unknown',
    resultRef?: string,
  ) =>
    completeCall(store, clock, {
      key: keyOf(action),
      actionHash: actionHash(action),
      attempt,
      tool: descriptor,
      response,
      ...(resultRef === undefined ? {} : { resultRef }),
    });
  const counter = async (descriptor: ToolDescriptor, runId: RunId = RUN_ID) => {
    const held = await store.getCounter({
      tenantId: TENANT,
      environment: 'test',
      runId,
      tool: descriptor.mcpName,
    });
    return { count: held?.count ?? 0, sumMinor: held?.sumMinor ?? 0 };
  };
  const pastWindow = () => clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS + 1);
  return { store, clock, begin, complete, counter, pastWindow };
}

function entryOf(decision: BeginDecision): LedgerEntry {
  if (decision.kind === 'reject') throw new Error(`rejected: ${decision.reason}`);
  return decision.entry;
}

describe('beginCall and completeCall', () => {
  it('reserves the key on the first call and lets it through', async () => {
    const { begin, counter, store } = setup();
    const action = chargeAction();
    const decision = await begin(action, postCharge);
    expect(decision.kind).toBe('proceed');
    expect(mayDispatch(decision)).toBe(true);
    expect(entryOf(decision)).toMatchObject({
      state: 'RESERVED',
      attempts: 1,
      actionHash: actionHash(action),
      tool: 'tms___postCharge',
      lane: 'step',
      runId: RUN_ID,
    });
    expect(await counter(postCharge)).toEqual({ count: 1, sumMinor: 18000 });
    expect(store.allEntries()).toHaveLength(1);
  });

  it('replays a committed write: the second delivery gets the recorded result and is not sent', async () => {
    const { begin, complete, counter } = setup();
    const action = chargeAction();
    await begin(action, postCharge);
    const done = await complete(action, postCharge, 1, 'success', 'results/charge-1.json');
    expect(done).toMatchObject({ outcome: 'committed', resultRef: 'results/charge-1.json' });

    for (let delivery = 0; delivery < 3; delivery += 1) {
      const again = await begin(action, postCharge);
      expect(again).toMatchObject({ kind: 'replay', resultRef: 'results/charge-1.json' });
      expect(mayDispatch(again)).toBe(false);
      expect(beginDecisionError(again)).toBeUndefined();
    }
    // A second success for the same key answers with the first recorded result.
    expect(await complete(action, postCharge, 1, 'success', 'results/charge-2.json')).toMatchObject({
      outcome: 'committed',
      resultRef: 'results/charge-1.json',
    });
    expect(await counter(postCharge)).toEqual({ count: 1, sumMinor: 18000 });
  });

  it('rejects the same key with a different action', async () => {
    const { begin } = setup();
    const action = chargeAction();
    await begin(action, postCharge);
    const changed: Action = { ...action, input: { ...action.input, amountMinor: 99000 } };
    const decision = await begin(changed, postCharge);
    expect(decision).toMatchObject({ kind: 'reject', reason: 'idempotency_conflict' });
    expect(beginDecisionError(decision)?.code).toBe('idempotency_conflict');
    // And a completion for another action changes nothing.
    expect(
      await completeCall(setup().store, new FakeClock(), {
        key: keyOf(action),
        actionHash: actionHash(changed),
        attempt: 1,
        tool: postCharge,
        response: 'success',
        resultRef: 'r',
      }),
    ).toEqual({ outcome: 'ignored', reason: 'no_entry' });
  });

  it('holds back while an earlier attempt may still be in flight', async () => {
    const { begin, clock } = setup();
    const action = chargeAction();
    await begin(action, postCharge);
    clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS - 1);
    const decision = await begin(action, postCharge);
    expect(decision).toMatchObject({ kind: 'reject', reason: 'in_flight' });
    expect(mayDispatch(decision)).toBe(false);
    // The caller is told to come back; the next attempt reconciles through the ledger.
    expect(beginDecisionError(decision)?.code).toBe('reconcile_required');
  });

  describe('a reserved entry left by a crash or a lost response', () => {
    it('native: sends again under the same key, which the target deduplicates', async () => {
      const { begin, complete, pastWindow, counter } = setup();
      const action = chargeAction();
      await begin(action, postCharge);
      pastWindow();
      const decision = await begin(action, postCharge);
      expect(decision).toMatchObject({ kind: 'reconcile', method: 'resend' });
      expect(entryOf(decision)).toMatchObject({ state: 'RESERVED', attempts: 2 });
      expect(mayDispatch(decision)).toBe(true);
      expect(await counter(postCharge)).toEqual({ count: 1, sumMinor: 18000 });
      expect(await complete(action, postCharge, 2, 'success', 'results/charge-1.json')).toMatchObject({
        outcome: 'committed',
      });
    });

    it('native: a write parked as UNKNOWN by a run that gave up is resent under its key after the window', async () => {
      const { store, clock, begin, complete, counter } = setup();
      const action = chargeAction();
      await begin(action, postCharge);
      // The last attempt of the step parks the open write; the operator chooses to retry later.
      await markUnknown(store, clock, { key: keyOf(action), actionHash: actionHash(action) });
      const early = await begin(action, postCharge);
      expect(early).toMatchObject({ kind: 'reject', reason: 'in_flight' });
      expect(mayDispatch(early)).toBe(false);
      clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS + 1);
      const decision = await begin(action, postCharge);
      expect(decision).toMatchObject({ kind: 'reconcile', method: 'resend' });
      expect(entryOf(decision)).toMatchObject({ state: 'RESERVED', attempts: 2 });
      expect(mayDispatch(decision)).toBe(true);
      // The resend does not count the charge a second time.
      expect(await counter(postCharge)).toEqual({ count: 1, sumMinor: 18000 });
      expect(await complete(action, postCharge, 2, 'success', 'results/charge-1.json')).toMatchObject({
        outcome: 'committed',
      });
    });

    it('lookup: does not send; asks for the reconcile read and acts on what it finds', async () => {
      const { begin, pastWindow, store, clock } = setup();
      const action = weightAction();
      await begin(action, correctWeight);
      pastWindow();
      const decision = await begin(action, correctWeight);
      expect(decision).toMatchObject({
        kind: 'reconcile',
        method: 'lookup',
        reconcile: { tool: 'tms___findChange', keyArgument: 'clientRef' },
      });
      expect(mayDispatch(decision)).toBe(false);
      expect(beginDecisionError(decision)?.code).toBe('reconcile_required');
      const reconcile = (finding: Parameters<typeof resolveReconcile>[2]['finding']) =>
        resolveReconcile(store, clock, {
          key: keyOf(action),
          actionHash: actionHash(action),
          attempt: entryOf(decision).attempts,
          tool: correctWeight,
          finding,
        });

      // Inconclusive: nothing changes, the next attempt reconciles again.
      expect(await reconcile({ kind: 'inconclusive' })).toMatchObject({ outcome: 'unknown', next: 'lookup' });
      expect(await begin(action, correctWeight)).toMatchObject({ kind: 'reconcile', method: 'lookup' });

      // Found: the write landed. It is committed and replayed, never sent again.
      expect(await reconcile({ kind: 'applied', resultRef: 'results/change-7.json' })).toMatchObject({
        outcome: 'committed',
      });
      expect(await begin(action, correctWeight)).toMatchObject({
        kind: 'replay',
        resultRef: 'results/change-7.json',
      });
    });

    it('lookup: a write that is found not to have landed may be sent again, as a new attempt', async () => {
      const { begin, pastWindow, store, clock } = setup();
      const action = weightAction();
      await begin(action, correctWeight);
      pastWindow();
      const decision = await begin(action, correctWeight);
      const result = await resolveReconcile(store, clock, {
        key: keyOf(action),
        actionHash: actionHash(action),
        attempt: entryOf(decision).attempts,
        tool: correctWeight,
        finding: { kind: 'not_applied' },
      });
      expect(result).toMatchObject({ outcome: 'failed_definite' });
      const next = await begin(action, correctWeight);
      expect(next.kind).toBe('proceed');
      expect(entryOf(next).attempts).toBe(2);
    });

    it('none: parks the entry as UNKNOWN for a person and never sends it again', async () => {
      const { begin, pastWindow, clock } = setup();
      const action = messageAction();
      await begin(action, postMessage);
      pastWindow();
      const decision = await begin(action, postMessage);
      expect(decision).toMatchObject({ kind: 'reconcile', method: 'manual' });
      expect(entryOf(decision).state).toBe('UNKNOWN');
      expect(beginDecisionError(decision)?.code).toBe('tool_outcome_unknown');
      for (let later = 0; later < 5; later += 1) {
        clock.advanceSeconds(3600);
        const again = await begin(action, postMessage);
        expect(again).toMatchObject({ kind: 'reconcile', method: 'manual' });
        expect(mayDispatch(again)).toBe(false);
      }
    });
  });

  describe('resendOf, and a refusal before dispatch', () => {
    it('a first attempt resends nothing: no resendOf, and a refusal of it is a definite failure', async () => {
      const { begin, store } = setup();
      const action = chargeAction();
      const first = entryOf(await begin(action, postCharge));
      expect(first).not.toHaveProperty('resendOf');
      expect(await store.getEntry(keyOf(action))).not.toHaveProperty('resendOf');
      expect(refusedAttemptClass(first)).toBe('definite_failure');
    });

    it('a native resend of a reserved entry records it; a refusal of that resend leaves the write open', async () => {
      const { begin, complete, counter, pastWindow, store } = setup();
      const action = chargeAction();
      await begin(action, postCharge);
      pastWindow();
      const decision = await begin(action, postCharge);
      expect(decision).toMatchObject({ kind: 'reconcile', method: 'resend' });
      expect(entryOf(decision)).toMatchObject({ state: 'RESERVED', attempts: 2, resendOf: 'RESERVED' });
      expect(await store.getEntry(keyOf(action))).toMatchObject({ resendOf: 'RESERVED' });
      expect(refusedAttemptClass(entryOf(decision))).toBe('unknown');
      // Settled as the interceptor settles it: unknown, so nothing is written and the share stays.
      expect(await complete(action, postCharge, 2, 'unknown')).toMatchObject({
        outcome: 'unknown',
        next: 'resend',
      });
      expect(await store.getEntry(keyOf(action))).toMatchObject({ state: 'RESERVED', attempts: 2 });
      expect(await counter(postCharge)).toEqual({ count: 1, sumMinor: 18000 });
    });

    it('a native resend of a parked entry records that it was UNKNOWN', async () => {
      const { begin, clock, pastWindow, store } = setup();
      const action = chargeAction();
      await begin(action, postCharge);
      await markUnknown(store, clock, { key: keyOf(action), actionHash: actionHash(action) });
      pastWindow();
      const decision = await begin(action, postCharge);
      expect(decision).toMatchObject({ kind: 'reconcile', method: 'resend' });
      expect(entryOf(decision)).toMatchObject({ state: 'RESERVED', attempts: 2, resendOf: 'UNKNOWN' });
      expect(refusedAttemptClass(entryOf(decision))).toBe('unknown');
    });

    it('the fresh claim after a definite failure clears it: nothing earlier can have landed', async () => {
      const { begin, complete, counter, pastWindow, store } = setup();
      const action = chargeAction();
      await begin(action, postCharge);
      pastWindow();
      expect(entryOf(await begin(action, postCharge))).toMatchObject({ resendOf: 'RESERVED' });
      // The target rejected the resend: the key did not apply, and the entry closes.
      expect(await complete(action, postCharge, 2, 'definite_failure')).toMatchObject({
        outcome: 'failed_definite',
      });
      const fresh = await begin(action, postCharge);
      expect(fresh.kind).toBe('proceed');
      expect(entryOf(fresh)).toMatchObject({ state: 'RESERVED', attempts: 3 });
      expect(entryOf(fresh)).not.toHaveProperty('resendOf');
      expect(await store.getEntry(keyOf(action))).not.toHaveProperty('resendOf');
      expect(refusedAttemptClass(entryOf(fresh))).toBe('definite_failure');
      expect(await counter(postCharge)).toEqual({ count: 1, sumMinor: 18000 });
    });
  });

  describe('the response of a dispatched call', () => {
    it('a definite rejection closes the entry, gives the share back, and allows a new attempt', async () => {
      const { begin, complete, counter } = setup();
      const action = chargeAction();
      await begin(action, postCharge);
      const failed = await completeCall(setup().store, new FakeClock(), {
        key: keyOf(action),
        actionHash: actionHash(action),
        attempt: 1,
        tool: postCharge,
        response: 'definite_failure',
      });
      expect(failed).toEqual({ outcome: 'ignored', reason: 'no_entry' });

      const result = await complete(action, postCharge, 1, 'definite_failure');
      expect(result).toMatchObject({ outcome: 'failed_definite' });
      expect(result.outcome === 'failed_definite' ? result.entry.failure : undefined).toMatchObject({
        code: 'tool_failed',
      });
      expect(await counter(postCharge)).toEqual({ count: 0, sumMinor: 0 });
      const next = await begin(action, postCharge);
      expect(next.kind).toBe('proceed');
      expect(entryOf(next)).toMatchObject({ state: 'RESERVED', attempts: 2 });
      expect(entryOf(next)).not.toHaveProperty('failure');
      expect(await counter(postCharge)).toEqual({ count: 1, sumMinor: 18000 });
    });

    it('a time-out leaves the outcome open: the entry is not closed and the share is kept', async () => {
      const { begin, complete, counter, store } = setup();
      const charge = chargeAction();
      await begin(charge, postCharge);
      expect(await complete(charge, postCharge, 1, 'unknown')).toMatchObject({
        outcome: 'unknown',
        next: 'resend',
      });
      expect(store.allEntries()[0]?.state).toBe('RESERVED');
      expect(await counter(postCharge)).toEqual({ count: 1, sumMinor: 18000 });

      const weight = weightAction();
      await begin(weight, correctWeight);
      expect(await complete(weight, correctWeight, 1, 'unknown')).toMatchObject({
        outcome: 'unknown',
        next: 'lookup',
      });

      const message = stepAction(postMessage, { channel: 'ocean-import', text: 'Handled' }, 'b');
      await begin(message, postMessage);
      const parked = await complete(message, postMessage, 1, 'unknown');
      expect(parked).toMatchObject({ outcome: 'unknown', next: 'manual' });
      expect(parked.outcome === 'unknown' ? parked.entry.state : undefined).toBe('UNKNOWN');
    });

    it('ignores a failure or time-out of an attempt the entry has moved on from', async () => {
      const { begin, complete, pastWindow, store } = setup();
      const action = chargeAction();
      await begin(action, postCharge);
      pastWindow();
      await begin(action, postCharge);
      // The late rejection of attempt 1 must not close the entry while attempt 2 is on its way.
      expect(await complete(action, postCharge, 1, 'definite_failure')).toEqual({
        outcome: 'ignored',
        reason: 'stale_attempt',
      });
      expect(await complete(action, postCharge, 1, 'unknown')).toEqual({
        outcome: 'ignored',
        reason: 'stale_attempt',
      });
      expect(store.allEntries()[0]).toMatchObject({ state: 'RESERVED', attempts: 2 });
      // A success is the truth about the effect whichever attempt reports it.
      expect(await complete(action, postCharge, 1, 'success', 'results/charge-1.json')).toMatchObject({
        outcome: 'committed',
      });
    });

    it('ignores a late failure after the entry was settled', async () => {
      const { begin, complete } = setup();
      const action = chargeAction();
      await begin(action, postCharge);
      await complete(action, postCharge, 1, 'success', 'results/charge-1.json');
      expect(await complete(action, postCharge, 1, 'definite_failure')).toEqual({
        outcome: 'ignored',
        reason: 'already_settled',
      });
      expect(await begin(action, postCharge)).toMatchObject({ kind: 'replay' });
    });

    it('a late success revives an entry that was closed as failed, and restores its share of the limit', async () => {
      const { begin, complete, counter, store, clock } = setup();
      const action = chargeAction();
      await begin(action, postCharge);
      await complete(action, postCharge, 1, 'definite_failure');
      expect(await counter(postCharge)).toEqual({ count: 0, sumMinor: 0 });
      const revived = await completeCall(store, clock, {
        key: keyOf(action),
        actionHash: actionHash(action),
        attempt: 1,
        tool: postCharge,
        response: 'success',
        resultRef: 'results/charge-1.json',
        amountMinor: 18000,
      });
      expect(revived).toMatchObject({ outcome: 'committed' });
      expect(revived.outcome === 'committed' ? revived.entry : undefined).not.toHaveProperty('failure');
      expect(await counter(postCharge)).toEqual({ count: 1, sumMinor: 18000 });
    });

    it('refuses to commit a success without a result to replay', async () => {
      const { begin, complete } = setup();
      const action = chargeAction();
      await begin(action, postCharge);
      await expect(complete(action, postCharge, 1, 'success')).rejects.toMatchObject({ code: 'internal' });
    });
  });

  it('waits for the in-flight window before it reads for a parked entry too', async () => {
    const { begin, store, clock, pastWindow } = setup();
    const action = weightAction();
    await begin(action, correctWeight);
    const parked = await markUnknown(store, clock, { key: keyOf(action), actionHash: actionHash(action) });
    expect(parked?.state).toBe('UNKNOWN');
    // The call may still land; a read now could miss it and wrongly free the key.
    expect(await begin(action, correctWeight)).toMatchObject({ kind: 'reject', reason: 'in_flight' });
    pastWindow();
    expect(await begin(action, correctWeight)).toMatchObject({ kind: 'reconcile', method: 'lookup' });
    // Parking is idempotent and touches nothing that is settled.
    expect(
      (await markUnknown(store, clock, { key: keyOf(action), actionHash: actionHash(action) }))?.state,
    ).toBe('UNKNOWN');
  });

  it('ignores a reconcile finding about an older attempt', async () => {
    const { begin, pastWindow, store, clock, complete } = setup();
    const action = weightAction();
    await begin(action, correctWeight);
    pastWindow();
    const first = await begin(action, correctWeight);
    const finding = (attempt: number) =>
      resolveReconcile(store, clock, {
        key: keyOf(action),
        actionHash: actionHash(action),
        attempt,
        tool: correctWeight,
        finding: { kind: 'not_applied' },
      });
    await finding(entryOf(first).attempts);
    const second = await begin(action, correctWeight);
    expect(entryOf(second).attempts).toBe(2);
    // A slow reader that also found nothing for attempt 1 must not close attempt 2, which is on its way.
    expect(await finding(1)).toEqual({ outcome: 'ignored', reason: 'stale_attempt' });
    expect(await complete(action, correctWeight, 2, 'success', 'results/change-7.json')).toMatchObject({
      outcome: 'committed',
    });
    expect(await finding(2)).toEqual({ outcome: 'ignored', reason: 'already_settled' });
  });

  describe('fail closed', () => {
    it('rejects when the ledger cannot be reached, and never throws', async () => {
      const { begin, store } = setup();
      store.beforeOperation = () => Promise.reject(new Error('ProvisionedThroughputExceededException'));
      const decision = await begin(chargeAction(), postCharge);
      expect(decision).toMatchObject({ kind: 'reject', reason: 'store_unavailable' });
      expect(mayDispatch(decision)).toBe(false);
      expect(beginDecisionError(decision)?.code).toBe('upstream_timeout');
    });

    it('rejects when the store fails between the reservation of the limit and the entry', async () => {
      const { begin, store, counter } = setup();
      store.beforeOperation = (operation) =>
        operation === 'putEntryIfAbsent' ? Promise.reject(new Error('timeout')) : Promise.resolve();
      expect(await begin(chargeAction(), postCharge)).toMatchObject({
        kind: 'reject',
        reason: 'store_unavailable',
      });
      // The share stays reserved under the key; the next attempt reuses it and counts once.
      store.beforeOperation = () => Promise.resolve();
      expect((await begin(chargeAction(), postCharge)).kind).toBe('proceed');
      expect(await counter(postCharge)).toEqual({ count: 1, sumMinor: 18000 });
    });

    it('rejects a monetary call whose amount cannot be read', async () => {
      const { begin } = setup();
      const action = chargeAction();
      const broken: Action = { ...action, input: { ...action.input, amountMinor: '18000' } };
      const decision = await begin(broken, postCharge);
      expect(decision).toMatchObject({ kind: 'reject', reason: 'invalid_call' });
      expect(beginDecisionError(decision)?.code).toBe('validation');
    });

    it('rejects an action that names another tool than the descriptor', async () => {
      const { begin } = setup();
      expect(await begin(chargeAction(), correctWeight)).toMatchObject({
        kind: 'reject',
        reason: 'invalid_call',
      });
    });

    it('gives up after losing the conditional write too often, without sending', async () => {
      const { begin, store } = setup();
      const action = chargeAction();
      // Another invocation takes the key between this one's read and its write, every time.
      const real = store.putEntryIfAbsent.bind(store);
      store.putEntryIfAbsent = () => Promise.resolve(false);
      const getEntry = store.getEntry.bind(store);
      store.getEntry = () => Promise.resolve(undefined);
      const decision = await begin(action, postCharge);
      expect(decision).toMatchObject({ kind: 'reject', reason: 'contention' });
      store.putEntryIfAbsent = real;
      store.getEntry = getEntry;
    });
  });

  it('keeps a business key for 400 days and a step key for 90, counted from the run deadline when given', async () => {
    const { store, clock } = setup();
    const now = Math.floor(clock.now().getTime() / 1000);
    const business = await beginCall(store, clock, {
      action: chargeAction(),
      tool: postCharge,
      runId: RUN_ID,
      stepId: POST_FEES,
      lane: 'step',
    });
    expect(entryOf(business).expiresAt).toBe(now + 400 * 86_400);
    const step = await beginCall(store, clock, {
      action: weightAction(),
      tool: correctWeight,
      runId: RUN_ID,
      stepId: CORRECT_WEIGHT,
      lane: 'step',
      retainFrom: now + 1000,
    });
    expect(entryOf(step).expiresAt).toBe(now + 1000 + 90 * 86_400);
  });
});

describe('durable limits', () => {
  const limit = { sumMinor: 50000 };

  it('lets calls through up to the limit and rejects the one that would pass it', async () => {
    const { begin, counter } = setup();
    expect((await begin(chargeAction('MSKU1234565'), postCharge, { limit })).kind).toBe('proceed');
    expect((await begin(chargeAction('CSQU3054383'), postCharge, { limit })).kind).toBe('proceed');
    const third = await begin(chargeAction('TGHU7654329'), postCharge, { limit });
    expect(third).toMatchObject({ kind: 'reject', reason: 'limit_exceeded' });
    expect(beginDecisionError(third)?.code).toBe('policy_denied');
    // Exactly reaching the limit is allowed.
    expect((await begin(chargeAction('TGHU7654329', 14000), postCharge, { limit })).kind).toBe('proceed');
    expect(await counter(postCharge)).toEqual({ count: 3, sumMinor: 50000 });
  });

  it('counts a repeated delivery once', async () => {
    const { begin, complete, counter, pastWindow } = setup();
    const action = chargeAction();
    await begin(action, postCharge, { limit });
    pastWindow();
    await begin(action, postCharge, { limit });
    await complete(action, postCharge, 2, 'success', 'results/charge-1.json');
    await begin(action, postCharge, { limit });
    expect(await counter(postCharge)).toEqual({ count: 1, sumMinor: 18000 });
  });

  it('gives the share back on a definite failure, so a failed call does not use up the limit', async () => {
    const { begin, complete, counter } = setup();
    const first = chargeAction('MSKU1234565');
    const second = chargeAction('CSQU3054383');
    await begin(first, postCharge, { limit });
    await begin(second, postCharge, { limit });
    expect((await begin(chargeAction('TGHU7654329'), postCharge, { limit })).kind).toBe('reject');
    await complete(second, postCharge, 1, 'definite_failure');
    expect(await counter(postCharge)).toEqual({ count: 1, sumMinor: 18000 });
    expect((await begin(chargeAction('TGHU7654329'), postCharge, { limit })).kind).toBe('proceed');
  });

  it('keeps the share while the outcome is unknown, because the money may have moved', async () => {
    const { begin, complete, counter } = setup();
    const first = chargeAction('MSKU1234565');
    await begin(first, postCharge, { limit });
    await begin(chargeAction('CSQU3054383'), postCharge, { limit });
    await complete(first, postCharge, 1, 'unknown');
    expect(await counter(postCharge)).toEqual({ count: 2, sumMinor: 36000 });
    expect((await begin(chargeAction('TGHU7654329'), postCharge, { limit })).kind).toBe('reject');
  });

  it('does not let a failed attempt take away the share of the attempt that followed it', async () => {
    const { begin, complete, counter, store, clock } = setup();
    const action = chargeAction();
    await begin(action, postCharge, { limit });
    await complete(action, postCharge, 1, 'definite_failure');
    const second = await begin(action, postCharge, { limit });
    expect(entryOf(second).attempts).toBe(2);
    // The release that belongs to attempt 1 arrives late, after attempt 2 has claimed the entry.
    const late = await settleLimit(store, clock, {
      ref: { tenantId: TENANT, environment: 'test', runId: RUN_ID, tool: postCharge.mcpName },
      reservationId: action.idempotencyKey,
      outcome: 'failed_definite',
      failedEntry: { key: keyOf(action), attempts: 1 },
    });
    expect(late).toBe('kept');
    expect(await counter(postCharge)).toEqual({ count: 1, sumMinor: 18000 });
  });

  it('does not count a retry of a failed call that no longer fits the limit, and sends nothing', async () => {
    const { begin, complete, counter, store } = setup();
    const first = chargeAction('MSKU1234565');
    await begin(first, postCharge, { limit });
    await complete(first, postCharge, 1, 'definite_failure');
    await begin(chargeAction('CSQU3054383', 40000), postCharge, { limit });
    const retry = await begin(first, postCharge, { limit });
    expect(retry).toMatchObject({ kind: 'reject', reason: 'limit_exceeded' });
    expect(await counter(postCharge)).toEqual({ count: 1, sumMinor: 40000 });
    expect(store.allEntries().find((entry) => entry.idempotencyKey === first.idempotencyKey)?.state).toBe(
      'FAILED_DEFINITE',
    );
  });

  it('counts an approved call without enforcing the limit on it, so later calls see the true total', async () => {
    const { begin, counter } = setup();
    await begin(chargeAction('MSKU1234565', 40000), postCharge, { limit });
    expect((await begin(chargeAction('CSQU3054383', 40000), postCharge, { limit })).kind).toBe('reject');
    expect(
      (await begin(chargeAction('CSQU3054383', 40000), postCharge, { limit, lane: 'approved' })).kind,
    ).toBe('proceed');
    expect(await counter(postCharge)).toEqual({ count: 2, sumMinor: 80000 });
    expect((await begin(chargeAction('TGHU7654329', 100), postCharge, { limit })).kind).toBe('reject');
  });

  it('enforces a call count, and keeps the counters of two runs apart', async () => {
    const { begin, counter } = setup();
    const countLimit = { count: 1 };
    expect((await begin(chargeAction('MSKU1234565'), postCharge, { limit: countLimit })).kind).toBe(
      'proceed',
    );
    expect((await begin(chargeAction('CSQU3054383'), postCharge, { limit: countLimit })).kind).toBe('reject');
    expect(
      (await begin(chargeAction('CSQU3054383'), postCharge, { limit: countLimit, runId: OTHER_RUN_ID })).kind,
    ).toBe('proceed');
    expect(await counter(postCharge, OTHER_RUN_ID)).toEqual({ count: 1, sumMinor: 18000 });
  });

  it('cannot be overshot by concurrent calls', async () => {
    const { begin, counter } = setup();
    const containers = ['MSKU1234565', 'CSQU3054383', 'TGHU7654329', 'MSKU0000017', 'MSKU0000022'];
    const decisions = await Promise.all(
      containers.map((containerNo) => begin(chargeAction(containerNo), postCharge, { limit })),
    );
    expect(decisions.filter((decision) => decision.kind === 'proceed')).toHaveLength(2);
    expect(decisions.filter((decision) => decision.kind === 'reject')).toHaveLength(3);
    expect(await counter(postCharge)).toEqual({ count: 2, sumMinor: 36000 });
  });

  it('reserves and settles on its own, for callers that hold a limit outside a tool call', async () => {
    const { store, clock } = setup();
    const ref = { tenantId: TENANT, environment: 'test' as const, runId: RUN_ID, tool: postCharge.mcpName };
    expect(
      await checkAndReserveLimit(store, clock, {
        ref,
        reservationId: 'k1',
        amountMinor: 30000,
        limit,
        enforce: true,
      }),
    ).toEqual({
      ok: true,
      fresh: true,
    });
    expect(
      await checkAndReserveLimit(store, clock, {
        ref,
        reservationId: 'k1',
        amountMinor: 30000,
        limit,
        enforce: true,
      }),
    ).toEqual({
      ok: true,
      fresh: false,
    });
    expect(
      await checkAndReserveLimit(store, clock, {
        ref,
        reservationId: 'k2',
        amountMinor: 30000,
        limit,
        enforce: true,
      }),
    ).toEqual({
      ok: false,
      reason: 'limit_exceeded',
      limit,
    });
    expect(await settleLimit(store, clock, { ref, reservationId: 'k1', outcome: 'committed' })).toBe('kept');
    expect(await settleLimit(store, clock, { ref, reservationId: 'k1', outcome: 'unknown' })).toBe('kept');
    expect(await settleLimit(store, clock, { ref, reservationId: 'k1', outcome: 'failed_definite' })).toBe(
      'released',
    );
    expect(await settleLimit(store, clock, { ref, reservationId: 'k1', outcome: 'failed_definite' })).toBe(
      'kept',
    );
    expect((await store.getCounter(ref))?.sumMinor).toBe(0);
  });
});

describe('classifyToolResponse', () => {
  it.each([
    [{ dispatched: false }, 'definite_failure'],
    [{ dispatched: true }, 'success'],
    [{ dispatched: true, targetStatus: 200 }, 'success'],
    [{ dispatched: true, targetStatus: 201, isError: false }, 'success'],
    [{ dispatched: true, targetStatus: 400 }, 'definite_failure'],
    [{ dispatched: true, targetStatus: 404 }, 'definite_failure'],
    [{ dispatched: true, targetStatus: 409 }, 'definite_failure'],
    [{ dispatched: true, targetStatus: 422, isError: true }, 'definite_failure'],
    // The target may have acted before it failed to say so.
    [{ dispatched: true, timedOut: true }, 'unknown'],
    [{ dispatched: true, timedOut: true, targetStatus: 200 }, 'unknown'],
    [{ dispatched: true, targetStatus: 500 }, 'unknown'],
    [{ dispatched: true, targetStatus: 502 }, 'unknown'],
    [{ dispatched: true, targetStatus: 503 }, 'unknown'],
    [{ dispatched: true, targetStatus: 408 }, 'unknown'],
    [{ dispatched: true, isError: true }, 'unknown'],
    [{ dispatched: true, targetStatus: 200, isError: true }, 'unknown'],
    [{ dispatched: true, targetStatus: 302 }, 'unknown'],
  ] as const)('%j is %s', (response, expected) => {
    expect(classifyToolResponse(response)).toBe(expected);
  });
});
