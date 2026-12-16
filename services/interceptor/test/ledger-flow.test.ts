import { type JsonObject, JsonObjectSchema, payloadObjectPrefix, policySessionId } from '@bosun/contracts';
import { DEFAULT_IN_FLIGHT_SECONDS, GATEWAY_DENIAL_TEXT, markUnknown, resolveReconcile } from '@bosun/core';
import { describe, expect, it } from 'vitest';
import { interceptRequest } from '../src/request.ts';
import { interceptResponse, responseFailure } from '../src/response.ts';
import {
  CHARGE,
  descriptor,
  type Harness,
  harness,
  RUN_ID,
  requestEvent,
  responseEvent,
  runContext,
  STEP_KEY,
  TENANT,
} from './support/fixtures.ts';
import { errorOf, ledgerMetaOf, resultOf, textResult, viaGateway } from './support/gateway.ts';
import { FakeTms } from './support/tms.ts';

const EXCEPTION = {
  reference: 'HF-SEA-10023',
  kind: 'WEIGHT_DISCREPANCY',
  summary: 'Declared 18,000 kg, weighed 21,400 kg',
  evidence: ['manifest line 4'],
} as const satisfies JsonObject;
const CANCEL = { reference: 'HF-SEA-10023', reason: 'Booking withdrawn' } as const satisfies JsonObject;

const signal = (): AbortSignal => new AbortController().signal;

/** The executor's next attempt: a new invocation signs a new run context and sends the same key. */
async function attempt(h: Harness, name: string, args: JsonObject, tms: FakeTms, id = 1) {
  const token = await runContext(h.clock);
  return viaGateway(
    h,
    requestEvent(name, args, { runContext: token, idempotencyKey: STEP_KEY, id }),
    tms.target,
  );
}

/** Reserve and dispatch, then lose the invocation before the response is recorded: the target acted. */
async function crashAfterDispatch(h: Harness, name: string, args: JsonObject, tms: FakeTms): Promise<void> {
  const token = await runContext(h.clock);
  const output = await interceptRequest(
    h.deps,
    requestEvent(name, args, { runContext: token, idempotencyKey: STEP_KEY }),
    signal(),
  );
  const forwarded = output.mcp.transformedGatewayRequest?.body;
  if (forwarded === undefined) throw new Error('not forwarded');
  tms.target(
    name,
    JsonObjectSchema.parse(JsonObjectSchema.parse(JSON.parse(JSON.stringify(forwarded.params))).arguments),
  );
}

/** What the executor does on `reconcile_required` with a lookup: the read, then `resolveReconcile`. */
async function executorReconciles(h: Harness, tms: FakeTms, tool: string, args: JsonObject): Promise<void> {
  const write = await attempt(h, tool, args, tms);
  const refusal = errorOf(write);
  expect(refusal).toMatchObject({ code: 'reconcile_required', reason: 'ledger.lookup' });
  const reconcile = JsonObjectSchema.parse(refusal.details.reconcile);
  const token = await runContext(h.clock);
  const read = await viaGateway(
    h,
    requestEvent(
      String(reconcile.tool),
      { [String(reconcile.keyArgument)]: STEP_KEY },
      { runContext: token, id: 9 },
    ),
    tms.target,
  );
  const found = resultOf(read).isError !== true;
  const objects = h.deps.objects(signal());
  const ledger = h.deps.ledger({ claimTag: 'executor', signal: signal() });
  const entry = [...h.ledger.entries.values()][0]?.entry;
  if (entry === undefined) throw new Error('no entry');
  await resolveReconcile(ledger, h.clock, {
    key: { tenantId: TENANT, environment: 'test', idempotencyKey: STEP_KEY },
    actionHash: entry.actionHash,
    attempt: Number(refusal.details.attempt),
    tool: descriptor(tool),
    finding: found
      ? { kind: 'applied', resultRef: await objects.putResult(RUN_ID, JSON.stringify(resultOf(read))) }
      : { kind: 'not_applied' },
  });
}

describe('ledger protocol through both interceptors', () => {
  it('a duplicate delivery of the same tool call dispatches once; the second is a ledger replay', async () => {
    const h = harness();
    const tms = new FakeTms();
    const first = await attempt(h, 'tms___postCharge', CHARGE, tms);
    const second = await attempt(h, 'tms___postCharge', CHARGE, tms, 2);
    expect(first.dispatched).toBe(true);
    expect(second.dispatched).toBe(false);
    expect(tms.calls).toHaveLength(1);
    expect(tms.effects).toEqual(['charge:chg_1']);
    expect(ledgerMetaOf(first)).toMatchObject({
      idempotencyKey: STEP_KEY,
      ledgerState: 'COMMITTED',
      replayed: false,
    });
    expect(ledgerMetaOf(second)).toMatchObject({
      idempotencyKey: STEP_KEY,
      ledgerState: 'COMMITTED',
      replayed: true,
    });
    expect(resultOf(second).structuredContent).toEqual(resultOf(first).structuredContent);
  });

  it('a replay checks the recorded bytes against the hash in their key and sends nothing if they changed', async () => {
    const h = harness();
    const tms = new FakeTms();
    await attempt(h, 'tms___postCharge', CHARGE, tms);
    for (const key of h.objects.objects.keys()) h.objects.objects.set(key, '{"content":[],"isError":false}');
    const replay = await attempt(h, 'tms___postCharge', CHARGE, tms, 2);
    expect(errorOf(replay)).toMatchObject({ code: 'upstream_timeout', reason: 'ledger.result_unreadable' });
    expect(tms.calls).toHaveLength(1);
  });

  it('records the same key and action whether the response interceptor sees the original or the transformed request', async () => {
    const h = harness();
    const tms = new FakeTms();
    const token = await runContext(h.clock);
    const event = requestEvent(
      'tms___postCharge',
      { ...CHARGE, idempotencyKey: 'model-value' },
      { runContext: token, idempotencyKey: STEP_KEY },
    );
    const call = await viaGateway(h, event, tms.target, { responseSeesOriginalRequest: true });
    expect(ledgerMetaOf(call)).toMatchObject({ ledgerState: 'COMMITTED' });
    expect([...h.ledger.entries.values()].map(({ entry }) => entry.state)).toEqual(['COMMITTED']);
  });

  it('lets a gateway retry of the same request through again instead of calling it in flight', async () => {
    const h = harness();
    const token = await runContext(h.clock);
    const event = requestEvent('tms___postCharge', CHARGE, { runContext: token, idempotencyKey: STEP_KEY });
    const first = await interceptRequest(h.deps, event, signal());
    const retried = await interceptRequest(h.deps, event, signal());
    expect(first.mcp.transformedGatewayRequest).toBeDefined();
    expect(retried.mcp.transformedGatewayRequest).toEqual(first.mcp.transformedGatewayRequest);
    // Another request with the same key (a new attempt of the executor) is held back while in flight.
    const other = await attempt(h, 'tms___postCharge', CHARGE, new FakeTms(), 2);
    expect(errorOf(other)).toMatchObject({ code: 'reconcile_required', reason: 'ledger.in_flight' });
  });
});

describe('a crash between reserve and commit, then a retry, does not repeat the side effect', () => {
  it('native: the write is sent again under the same key and the target deduplicates it', async () => {
    const h = harness();
    const tms = new FakeTms();
    await crashAfterDispatch(h, 'tms___postCharge', CHARGE, tms);
    expect(errorOf(await attempt(h, 'tms___postCharge', CHARGE, tms)).reason).toBe('ledger.in_flight');
    h.clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS + 1);
    const retry = await attempt(h, 'tms___postCharge', CHARGE, tms);
    expect(retry.dispatched).toBe(true);
    expect(tms.calls.map((call) => call.args.idempotencyKey)).toEqual([STEP_KEY, STEP_KEY]);
    expect(tms.effects).toEqual(['charge:chg_1']);
    expect(ledgerMetaOf(retry)).toMatchObject({ ledgerState: 'COMMITTED' });
    expect([...h.ledger.entries.values()][0]?.entry.attempts).toBe(2);
  });

  it('lookup: the write is not sent again; the reconcile read finds it and the retry replays it', async () => {
    const h = harness();
    const tms = new FakeTms();
    await crashAfterDispatch(h, 'tms___createException', EXCEPTION, tms);
    h.clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS + 1);
    await executorReconciles(h, tms, 'tms___createException', EXCEPTION);
    const retry = await attempt(h, 'tms___createException', EXCEPTION, tms, 3);
    expect(retry.dispatched).toBe(false);
    expect(ledgerMetaOf(retry)).toMatchObject({ ledgerState: 'COMMITTED', replayed: true });
    expect(tms.effects).toEqual([`exception:${STEP_KEY}`]);
    expect(tms.calls.filter((call) => call.name === 'tms___createException')).toHaveLength(1);
  });

  it('lookup: a reconcile read that finds nothing lets the next attempt send the write once', async () => {
    const h = harness();
    const tms = new FakeTms();
    const token = await runContext(h.clock);
    // Reserved, then lost before the target: nothing landed.
    await interceptRequest(
      h.deps,
      requestEvent('tms___createException', EXCEPTION, { runContext: token, idempotencyKey: STEP_KEY }),
      signal(),
    );
    h.clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS + 1);
    await executorReconciles(h, tms, 'tms___createException', EXCEPTION);
    const retry = await attempt(h, 'tms___createException', EXCEPTION, tms, 3);
    expect(retry.dispatched).toBe(true);
    expect(tms.effects).toEqual([`exception:${STEP_KEY}`]);
  });

  it('none: nothing can tell, so the write is parked for a person and never sent again', async () => {
    const h = harness();
    const tms = new FakeTms();
    await crashAfterDispatch(h, 'tms___cancelShipment', CANCEL, tms);
    h.clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS + 1);
    const retry = await attempt(h, 'tms___cancelShipment', CANCEL, tms);
    expect(retry.dispatched).toBe(false);
    expect(errorOf(retry)).toMatchObject({ code: 'tool_outcome_unknown', reason: 'ledger.manual' });
    expect(errorOf(retry).details).toMatchObject({ ledgerState: 'UNKNOWN' });
    const again = await attempt(h, 'tms___cancelShipment', CANCEL, tms, 2);
    expect(errorOf(again).code).toBe('tool_outcome_unknown');
    expect(tms.effects).toEqual(['cancel:HF-SEA-10023']);
  });
});

describe('a lost response (5xx after commit) ends as reconciled, not repeated', () => {
  it('lookup: the caller is told the outcome is unknown, then the reconcile read settles it', async () => {
    const h = harness();
    const tms = new FakeTms();
    tms.dropNextResponse = 'as_5xx';
    const lost = await attempt(h, 'tms___createException', EXCEPTION, tms);
    expect(lost.dispatched).toBe(true);
    expect(errorOf(lost)).toMatchObject({ code: 'reconcile_required', reason: 'ledger.unknown_lookup' });
    expect(JSON.stringify(lost.body).toLowerCase()).not.toContain('fail');
    expect([...h.ledger.entries.values()][0]?.entry.state).toBe('RESERVED');

    h.clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS + 1);
    await executorReconciles(h, tms, 'tms___createException', EXCEPTION);
    const retry = await attempt(h, 'tms___createException', EXCEPTION, tms, 3);
    expect(ledgerMetaOf(retry)).toMatchObject({ ledgerState: 'COMMITTED', replayed: true });
    expect(tms.effects).toEqual([`exception:${STEP_KEY}`]);
  });

  it('native: an error result that does not establish the outcome is resent once, and the target deduplicates', async () => {
    const h = harness();
    const tms = new FakeTms();
    tms.dropNextResponse = 'as_error_result';
    const lost = await attempt(h, 'tms___postCharge', CHARGE, tms);
    expect(errorOf(lost)).toMatchObject({ code: 'reconcile_required', reason: 'ledger.unknown_resend' });
    h.clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS + 1);
    const retry = await attempt(h, 'tms___postCharge', CHARGE, tms);
    expect(ledgerMetaOf(retry)).toMatchObject({ ledgerState: 'COMMITTED', replayed: false });
    expect(tms.effects).toEqual(['charge:chg_1']);
  });

  it('none: a lost response parks the write as unknown at once', async () => {
    const h = harness();
    const tms = new FakeTms();
    tms.dropNextResponse = 'as_5xx';
    const lost = await attempt(h, 'tms___cancelShipment', CANCEL, tms);
    expect(errorOf(lost)).toMatchObject({ code: 'tool_outcome_unknown', reason: 'ledger.unknown_manual' });
    expect([...h.ledger.entries.values()][0]?.entry.state).toBe('UNKNOWN');
  });
});

describe('durable limits', () => {
  const tms = new FakeTms();
  const limited = (h: Harness, key: string, id: number) =>
    runContext(h.clock, { limits: { tms___postCharge: { sumMinor: 50_000 } } }).then((token) =>
      viaGateway(
        h,
        requestEvent('tms___postCharge', CHARGE, { runContext: token, idempotencyKey: key, id }),
        tms.target,
      ),
    );

  it('the cumulative limit holds under concurrent calls (reservation semantics)', async () => {
    const h = harness();
    const keys = Array.from(
      { length: 6 },
      (_unused, index) => `step:post-fees:${String(index).repeat(64).slice(0, 64)}`,
    );
    const calls = await Promise.all(keys.map((key, index) => limited(h, key, index + 1)));
    const through = calls.filter((call) => call.dispatched);
    const refused = calls.filter((call) => !call.dispatched);
    // 2 × 18,000 = 36,000 fits under 50,000; a third would make 54,000.
    expect(through).toHaveLength(2);
    expect(refused.map((call) => errorOf(call))).toEqual(
      Array.from({ length: 4 }, () =>
        expect.objectContaining({ code: 'policy_denied', reason: 'ledger.limit_exceeded' }),
      ),
    );
    const counter = [...h.ledger.counters.values()][0];
    expect(counter).toMatchObject({ count: 2, sumMinor: 36_000 });
  });

  it('a rejection the target sends without a status keeps its share until the outcome is settled', async () => {
    const h = harness();
    const first = new FakeTms();
    first.rejectNext = true;
    const token = await runContext(h.clock, { limits: { tms___postCharge: { sumMinor: 20_000 } } });
    const rejected = await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, { runContext: token, idempotencyKey: STEP_KEY }),
      first.target,
    );
    // A rejection without a status is not proof that nothing happened: it is unknown, and the share stays.
    expect(errorOf(rejected).code).toBe('reconcile_required');
    expect([...h.ledger.counters.values()][0]).toMatchObject({ sumMinor: 18_000 });
  });

  it('a policy denial after the reservation closes the entry and gives the share back', async () => {
    const h = harness();
    const token = await runContext(h.clock, { limits: { tms___postCharge: { sumMinor: 20_000 } } });
    const event = requestEvent('tms___postCharge', CHARGE, { runContext: token, idempotencyKey: STEP_KEY });
    const output = await interceptRequest(h.deps, event, signal());
    expect(output.mcp.transformedGatewayRequest).toBeDefined();
    const denial = {
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: 'Tool Execution Denied' }], isError: true },
    };
    const response = await interceptResponse(h.deps, responseEvent(event, 200, denial), signal());
    expect(response.mcp.transformedGatewayResponse?.body).toMatchObject({
      result: { isError: true, _meta: { bosun: { ledgerState: 'FAILED_DEFINITE' } } },
    });
    expect([...h.ledger.counters.values()][0]).toMatchObject({ count: 0, sumMinor: 0 });
    expect(
      h.objects.decisions.some((record) => record.source === 'policy_engine' && record.effect === 'deny'),
    ).toBe(true);
  });
});

describe('a policy session the engine refused (409, a temporal policy changed)', () => {
  const refusal = { jsonrpc: '2.0', id: 1, error: { code: -32_000, message: 'Policy session invalidated' } };
  const limits = { tms___postCharge: { sumMinor: 20_000 } };
  const passedThrough = (body: JsonObject) => ({
    interceptorOutputVersion: '1.0',
    mcp: { transformedGatewayResponse: { statusCode: 409, body } },
  });

  /** The request interceptor reserves the write; then the engine refuses the session instead of the target. */
  async function reservedThenRefused(h: Harness) {
    const token = await runContext(h.clock, { limits });
    const event = requestEvent('tms___postCharge', CHARGE, { runContext: token, idempotencyKey: STEP_KEY });
    const forwarded = await interceptRequest(h.deps, event, signal());
    expect(forwarded.mcp.transformedGatewayRequest).toBeDefined();
    expect([...h.ledger.counters.values()][0]).toMatchObject({ count: 1, sumMinor: 18_000 });
    return responseEvent(event, 409, refusal);
  }

  it('passes the 409 of a write through unchanged and closes the entry as not dispatched, share given back', async () => {
    const h = harness();
    const output = await interceptResponse(h.deps, await reservedThenRefused(h), signal());
    expect(output).toEqual(passedThrough(refusal));
    expect([...h.ledger.entries.values()][0]?.entry).toMatchObject({
      state: 'FAILED_DEFINITE',
      failure: { code: 'policy_session_invalidated' },
    });
    expect([...h.ledger.counters.values()][0]).toMatchObject({ count: 0, sumMinor: 0 });
    expect(h.objects.decisions).toContainEqual(
      expect.objectContaining({
        source: 'policy_engine',
        effect: 'deny',
        reason: 'policy_session_invalidated',
      }),
    );

    // The caller renews its session and sends the same call with the same key: it reaches the target once.
    const tms = new FakeTms();
    const renewed = await runContext(h.clock, { limits, gen: 1 });
    const again = await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, {
        runContext: renewed,
        idempotencyKey: STEP_KEY,
        sessionId: policySessionId(RUN_ID, 1),
        id: 2,
      }),
      tms.target,
    );
    expect(again.dispatched).toBe(true);
    expect(tms.effects).toEqual(['charge:chg_1']);
    expect([...h.ledger.entries.values()][0]?.entry).toMatchObject({ state: 'COMMITTED', attempts: 2 });
    expect([...h.ledger.counters.values()][0]).toMatchObject({ count: 1, sumMinor: 18_000 });
  });

  it('passes the 409 of a read through unchanged and records it as the engine’s refusal', async () => {
    const h = harness();
    const token = await runContext(h.clock);
    const event = requestEvent('tms___getShipment', { reference: 'HF-SEA-10023' }, { runContext: token });
    const output = await interceptResponse(h.deps, responseEvent(event, 409, refusal), signal());
    expect(output).toEqual(passedThrough(refusal));
    expect(h.objects.decisions).toEqual([
      expect.objectContaining({ effect: 'deny', reason: 'policy_session_invalidated' }),
    ]);
  });

  it('still passes the 409 through when the ledger cannot record it, or the invocation fails; the entry stays open', async () => {
    const h = harness();
    const event = await reservedThenRefused(h);
    h.ledger.fault = 'error';
    expect(await interceptResponse(h.deps, event, signal())).toEqual(passedThrough(refusal));
    expect(responseFailure(event)).toEqual(passedThrough(refusal));
    // Not closed: the next attempt finds it in flight and reconciles, as for any open write.
    expect([...h.ledger.entries.values()][0]?.entry.state).toBe('RESERVED');
  });

  it('leaves alone an entry that another attempt has claimed since', async () => {
    const h = harness();
    const stale = await reservedThenRefused(h);
    h.clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS + 1);
    // A later attempt resends under the same key (native): the entry is now that attempt's.
    const renewed = await runContext(h.clock, { limits, gen: 1 });
    await interceptRequest(
      h.deps,
      requestEvent('tms___postCharge', CHARGE, {
        runContext: renewed,
        idempotencyKey: STEP_KEY,
        sessionId: policySessionId(RUN_ID, 1),
        id: 3,
      }),
      signal(),
    );
    expect(await interceptResponse(h.deps, stale, signal())).toEqual(passedThrough(refusal));
    expect([...h.ledger.entries.values()][0]?.entry).toMatchObject({ state: 'RESERVED', attempts: 2 });
  });

  it('closes a refused attempt that followed a definite failure: it resent nothing that may have landed', async () => {
    const h = harness();
    // Attempt 1 is refused and closed; attempt 2 starts afresh after that failure and is refused as well.
    expect(await interceptResponse(h.deps, await reservedThenRefused(h), signal())).toEqual(
      passedThrough(refusal),
    );
    const second = requestEvent('tms___postCharge', CHARGE, {
      runContext: await runContext(h.clock, { limits }),
      idempotencyKey: STEP_KEY,
      id: 2,
    });
    expect((await interceptRequest(h.deps, second, signal())).mcp.transformedGatewayRequest).toBeDefined();
    const claimed = [...h.ledger.entries.values()][0]?.entry;
    expect(claimed).toMatchObject({ state: 'RESERVED', attempts: 2 });
    expect(claimed?.resendOf).toBeUndefined();
    expect(await interceptResponse(h.deps, responseEvent(second, 409, refusal), signal())).toEqual(
      passedThrough(refusal),
    );
    expect([...h.ledger.entries.values()][0]?.entry).toMatchObject({ state: 'FAILED_DEFINITE', attempts: 2 });
    expect([...h.ledger.counters.values()][0]).toMatchObject({ count: 0, sumMinor: 0 });
  });
});

describe('a refusal before dispatch of a resend whose earlier attempt landed (native)', () => {
  const limits = { tms___postCharge: { sumMinor: 20_000 } };
  const OTHER_KEY = `step:post-fees:${'d'.repeat(64)}`;
  const KEY = { tenantId: TENANT, environment: 'test' as const, idempotencyKey: STEP_KEY };
  const sessionRefusal = {
    jsonrpc: '2.0',
    id: 2,
    error: { code: -32_000, message: 'Policy session invalidated' },
  };
  const denial = {
    jsonrpc: '2.0',
    id: 2,
    result: { content: [{ type: 'text', text: GATEWAY_DENIAL_TEXT }], isError: true },
  };
  const entryOf = (h: Harness) =>
    [...h.ledger.entries.values()].find(({ entry }) => entry.idempotencyKey === STEP_KEY)?.entry;
  const counterOf = (h: Harness) => [...h.ledger.counters.values()][0];

  /**
   * Attempt 1 posts chg_1 and its response is lost, so the entry stays open. After the in-flight window the
   * next attempt resends under the same key, and the request interceptor lets it through.
   */
  async function resendLetThrough(h: Harness, tms: FakeTms): Promise<JsonObject> {
    tms.dropNextResponse = 'as_5xx';
    const first = await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, {
        runContext: await runContext(h.clock, { limits }),
        idempotencyKey: STEP_KEY,
      }),
      tms.target,
    );
    expect(first.dispatched).toBe(true);
    expect(errorOf(first)).toMatchObject({ code: 'reconcile_required', reason: 'ledger.unknown_resend' });
    expect(tms.effects).toEqual(['charge:chg_1']);

    h.clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS + 1);
    const resend = requestEvent('tms___postCharge', CHARGE, {
      runContext: await runContext(h.clock, { limits }),
      idempotencyKey: STEP_KEY,
      id: 2,
    });
    expect((await interceptRequest(h.deps, resend, signal())).mcp.transformedGatewayRequest).toBeDefined();
    expect(entryOf(h)).toMatchObject({ state: 'RESERVED', attempts: 2, resendOf: 'RESERVED' });
    return resend;
  }

  it.each([
    ['an invalidated policy session (409)', 409, sessionRefusal],
    ['a policy denial', 200, denial],
  ] as const)(
    '%s of the resend leaves the write open with its share; it lands once',
    async (_name, status, body) => {
      const h = harness();
      const tms = new FakeTms();
      const resend = await resendLetThrough(h, tms);

      // 1. The refusal of the resend proves only that the resend was not sent.
      const output = await interceptResponse(h.deps, responseEvent(resend, status, body), signal());
      if (status === 409) {
        // The 409 passes unchanged, so the caller renews its session.
        expect(output).toEqual({
          interceptorOutputVersion: '1.0',
          mcp: { transformedGatewayResponse: { statusCode: 409, body } },
        });
      } else {
        // The denial is not final for the write: the caller is told its outcome is unknown and goes back
        // through the ledger, as for any open write, instead of taking the step down the denied path.
        const answered = {
          body: JsonObjectSchema.parse(output.mcp.transformedGatewayResponse?.body),
          statusCode: 200,
          dispatched: false,
        };
        expect(errorOf(answered)).toMatchObject({
          code: 'reconcile_required',
          reason: 'ledger.resend_denied',
          details: { attempt: 2 },
        });
      }
      const open = entryOf(h);
      if (open === undefined) throw new Error('no entry');
      expect(open).toMatchObject({ state: 'RESERVED', attempts: 2 });
      expect(open.failure).toBeUndefined();
      expect(counterOf(h)).toMatchObject({ count: 1, sumMinor: 18_000 });
      expect(h.objects.decisions).toContainEqual(
        expect.objectContaining({ source: 'policy_engine', effect: 'deny' }),
      );

      // 2. Another charge of the same run sees the landed charge in the counter and is refused.
      const other = await viaGateway(
        h,
        requestEvent('tms___postCharge', CHARGE, {
          runContext: await runContext(h.clock, { limits }),
          idempotencyKey: OTHER_KEY,
          id: 3,
        }),
        tms.target,
      );
      expect(other.dispatched).toBe(false);
      expect(errorOf(other)).toMatchObject({ code: 'policy_denied', reason: 'ledger.limit_exceeded' });
      expect(counterOf(h)).toMatchObject({ count: 1, sumMinor: 18_000 });

      // 3. A run that gives up can park the write for a person.
      const executorLedger = h.deps.ledger({ claimTag: 'executor', signal: signal() });
      const parked = await markUnknown(executorLedger, h.clock, { key: KEY, actionHash: open.actionHash });
      expect(parked?.state).toBe('UNKNOWN');

      // 4. A later attempt (on the renewed session after a 409) resends under the same key once nothing can be in
      // flight: the target answers with chg_1, and the write commits without a second effect or a second count.
      h.clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS + 1);
      const generation = status === 409 ? 1 : 0;
      const again = await viaGateway(
        h,
        requestEvent('tms___postCharge', CHARGE, {
          runContext: await runContext(h.clock, { limits, gen: generation }),
          idempotencyKey: STEP_KEY,
          sessionId: policySessionId(RUN_ID, generation),
          id: 4,
        }),
        tms.target,
      );
      expect(again.dispatched).toBe(true);
      expect(ledgerMetaOf(again)).toMatchObject({ ledgerState: 'COMMITTED', replayed: false });
      expect(tms.effects).toEqual(['charge:chg_1']);
      expect(entryOf(h)).toMatchObject({ state: 'COMMITTED', attempts: 3, resendOf: 'UNKNOWN' });
      expect(counterOf(h)).toMatchObject({ count: 1, sumMinor: 18_000 });
    },
  );
});

describe('response interceptor: contract and failure', () => {
  it('passes a read result through unchanged and records the policy decision', async () => {
    const h = harness();
    const token = await runContext(h.clock);
    const event = requestEvent('tms___getShipment', { reference: 'HF-SEA-10023' }, { runContext: token });
    const body = { jsonrpc: '2.0', id: 1, result: textResult({ status: 'IN_TRANSIT' }) };
    const output = await interceptResponse(h.deps, responseEvent(event, 200, body), signal());
    expect(output).toEqual({
      interceptorOutputVersion: '1.0',
      mcp: { transformedGatewayResponse: { statusCode: 200, body } },
    });
    expect(h.objects.decisions).toHaveLength(1);
  });

  it('narrows a tools/list answer to the tools of the step', async () => {
    const h = harness();
    const token = await runContext(h.clock, { tools: ['tms___getShipment'] });
    const event = {
      interceptorInputVersion: '1.0',
      mcp: {
        gatewayRequest: {
          headers: requestEventHeaders(token),
          body: { jsonrpc: '2.0', id: 4, method: 'tools/list' },
        },
        gatewayResponse: {
          statusCode: 200,
          body: {
            jsonrpc: '2.0',
            id: 4,
            result: { tools: [{ name: 'tms___getShipment' }, { name: 'tms___postCharge' }] },
          },
        },
      },
    };
    const output = await interceptResponse(h.deps, event, signal());
    expect(output.mcp.transformedGatewayResponse?.body).toEqual({
      jsonrpc: '2.0',
      id: 4,
      result: { tools: [{ name: 'tms___getShipment' }] },
    });
  });

  it('reports a write as outcome unknown, never failed, when the ledger cannot record the success', async () => {
    const h = harness();
    const tms = new FakeTms();
    const token = await runContext(h.clock);
    const event = requestEvent('tms___postCharge', CHARGE, { runContext: token, idempotencyKey: STEP_KEY });
    await interceptRequest(h.deps, event, signal());
    h.ledger.fault = 'error';
    const result = tms.target('tms___postCharge', { ...CHARGE, idempotencyKey: STEP_KEY });
    const output = await interceptResponse(
      h.deps,
      responseEvent(event, 200, { jsonrpc: '2.0', id: 1, result: result.result ?? {} }),
      signal(),
    );
    const call = {
      body: JsonObjectSchema.parse(output.mcp.transformedGatewayResponse?.body),
      statusCode: 200,
      dispatched: true,
    };
    expect(errorOf(call)).toMatchObject({ code: 'reconcile_required', reason: 'ledger.unavailable' });
  });

  it('reports a write as outcome unknown when the result cannot be stored', async () => {
    const h = harness();
    const tms = new FakeTms();
    h.objects.fault = 'error';
    const call = await attempt(h, 'tms___postCharge', CHARGE, tms);
    expect(errorOf(call).code).toBe('reconcile_required');
    expect([...h.ledger.entries.values()][0]?.entry.state).toBe('RESERVED');
  });

  it('ignores a failure of an attempt the entry has moved on from', async () => {
    const h = harness();
    const tms = new FakeTms();
    const token = await runContext(h.clock);
    const oldEvent = requestEvent('tms___createException', EXCEPTION, {
      runContext: token,
      idempotencyKey: STEP_KEY,
    });
    await interceptRequest(h.deps, oldEvent, signal());
    // The old attempt is lost; after the window a reconcile read finds nothing and a new attempt claims it.
    h.clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS + 1);
    await executorReconciles(h, tms, 'tms___createException', EXCEPTION);
    const newToken = await runContext(h.clock);
    await interceptRequest(
      h.deps,
      requestEvent('tms___createException', EXCEPTION, {
        runContext: newToken,
        idempotencyKey: STEP_KEY,
        id: 5,
      }),
      signal(),
    );
    // Now a late rejection of the old attempt arrives: it must not close the new attempt's entry.
    const late = { jsonrpc: '2.0', id: 1, result: textResult({ code: 'VALIDATION' }, true) };
    await interceptResponse(h.deps, responseEvent(oldEvent, 200, late), signal());
    expect([...h.ledger.entries.values()][0]?.entry).toMatchObject({ state: 'RESERVED', attempts: 2 });
  });

  it('keeps the tenant prefix for every object it writes', async () => {
    const h = harness();
    await attempt(h, 'tms___postCharge', CHARGE, new FakeTms());
    const prefix = payloadObjectPrefix(TENANT, 'test', RUN_ID);
    expect([...h.objects.objects.keys()].every((key) => key.startsWith(`${prefix}results/`))).toBe(true);
  });
});

function requestEventHeaders(token: string): JsonObject {
  const event = requestEvent('tms___getShipment', {}, { runContext: token });
  const mcp = JsonObjectSchema.parse(event.mcp);
  return JsonObjectSchema.parse(JsonObjectSchema.parse(mcp.gatewayRequest).headers);
}
