import {
  AGENT_INVOCATION_VERSION,
  AgentInvocationSchema,
  DEFAULT_PORT,
  GATEWAY_HEADERS,
  type JsonObject,
  policySessionId,
  STEP_ERRORS,
} from '@bosun/contracts';
import { DEFAULT_IN_FLIGHT_SECONDS, isRetryableStepError, verifyRunContext } from '@bosun/core';
import { describe, expect, it } from 'vitest';
import { publicKeyVerifier } from '../../interceptor/src/adapters/public-key-verifier.ts';
import { ISSUER, RUN_ID, runContextKeys, TENANT, tool } from '../../interceptor/test/support/fixtures.ts';
import { runTask } from '../src/dispatch.ts';
import type { AgentRuntime, AgentRuntimeRequest, Gateway, GatewayRequest } from '../src/ports.ts';
import { MAX_POLICY_GENERATION } from '../src/tool-call.ts';
import {
  type ExecutorHarness,
  executorHarness,
  failure,
  itemTask,
  portOf,
  runToForeach,
  signal,
  stepTask,
} from './support/harness.ts';

/**
 * A change of a temporal policy invalidates the policy sessions in flight, and the gateway answers 409
 * (§6.6, §10.3). The run continues on the session of the next generation; Dogwood's session history starts
 * from nothing there, while the ledger's durable counters, keyed by run, carry over (TD-07).
 */

const G1 = policySessionId(RUN_ID, 1);
const CHARGE_COUNTER = `${TENANT}#test#${RUN_ID}#tms___postCharge`;

const callsOf = (x: ExecutorHarness, name: string): GatewayRequest[] =>
  x.gatewayCalls.filter((call) => call.name === name);

const sessionsOf = (x: ExecutorHarness, name: string): (string | undefined)[] =>
  callsOf(x, name).map((call) => call.headers[GATEWAY_HEADERS.policySessionId]);

/** The `tool.called` events of a tool, in order. */
const toolEvents = (x: ExecutorHarness, name: string) =>
  x.events.flatMap((event) => (event.type === 'tool.called' && event.tool === name ? [event] : []));

/** The generation a call's run context carries, verified as the interceptor verifies it, headers included. */
async function signedGeneration(x: ExecutorHarness, call: GatewayRequest | undefined): Promise<number> {
  const verification = await verifyRunContext(
    x.h.deps.runContextVerifier,
    x.h.clock,
    call?.headers[GATEWAY_HEADERS.runContext],
    {
      issuer: ISSUER,
      tenantId: TENANT,
      environment: 'test',
      headers: {
        stepId: call?.headers[GATEWAY_HEADERS.stepId],
        policySessionId: call?.headers[GATEWAY_HEADERS.policySessionId],
      },
    },
  );
  if (!verification.ok)
    throw new Error(`the interceptor would refuse the run context: ${verification.reason}`);
  return verification.claims.gen;
}

describe('a 409 for the policy session', () => {
  it('moves the run to the next generation once; the read goes out again on it, signed for it', async () => {
    const x = executorHarness();
    await runTask(x.deps, stepTask(x, 'extract'), signal());
    x.policy.invalidSessions.add(RUN_ID);

    const output = await runTask(x.deps, stepTask(x, 'booking'), signal());
    expect(portOf(output)).toBe(DEFAULT_PORT);
    expect(sessionsOf(x, 'tms___getShipment')).toEqual([RUN_ID, G1]);
    expect(x.steps.generations.get(RUN_ID)).toBe(1);
    expect(x.steps.generationMoves).toBe(1);
    expect(await signedGeneration(x, callsOf(x, 'tms___getShipment').at(-1))).toBe(1);
    // The run's timeline says what the engine did: it refused the first read, which was not sent.
    expect(toolEvents(x, 'tms___getShipment').map((event) => [event.decision, event.outcome])).toEqual([
      ['denied', 'not_called'],
      ['allowed', 'succeeded'],
    ]);
    expect(toolEvents(x, 'tms___getShipment')[0]).toMatchObject({
      determiningPolicies: ['policy_engine'],
      reading: expect.stringMatching(/refused the policy session/),
    });

    // Later steps start on the new session and never move it again.
    const [key = ''] = await runToForeach(x, 'post-fees');
    expect(portOf(await runTask(x.deps, itemTask(x, 'post-fees', 0, key), signal()))).toBe(DEFAULT_PORT);
    expect(sessionsOf(x, 'tms___postCharge')).toEqual([G1]);
    expect(await signedGeneration(x, callsOf(x, 'tms___postCharge').at(-1))).toBe(1);
    expect(x.steps.generationMoves).toBe(1);
  });

  it('fails closed when the renewed session is refused as well: one move per call, never two', async () => {
    const x = executorHarness();
    await runTask(x.deps, stepTask(x, 'extract'), signal());
    x.policy.invalidSessions.add(RUN_ID).add(G1);

    const error = await failure(runTask(x.deps, stepTask(x, 'booking'), signal()));
    expect(error.name).toBe(STEP_ERRORS.retryable);
    expect(error.message).toMatch(/^policy_session_invalidated:/);
    expect(sessionsOf(x, 'tms___getShipment')).toEqual([RUN_ID, G1]);
    expect(x.steps.generations.get(RUN_ID)).toBe(1);
  });

  it('at the bound a 409 opens no new session: a read fails for good, a write is parked for a person', async () => {
    const last = policySessionId(RUN_ID, MAX_POLICY_GENERATION);

    const reading = executorHarness();
    await runTask(reading.deps, stepTask(reading, 'extract'), signal());
    reading.steps.generations.set(RUN_ID, MAX_POLICY_GENERATION);
    reading.policy.invalidSessions.add(last);
    const read = await failure(runTask(reading.deps, stepTask(reading, 'booking'), signal()));
    expect(read.name).toBe(STEP_ERRORS.fatal);
    expect(isRetryableStepError(read.name)).toBe(false);
    expect(read.message).toMatch(/^policy_session_invalidated:/);
    expect(sessionsOf(reading, 'tms___getShipment')).toEqual([last]);
    expect(reading.steps.generations.get(RUN_ID)).toBe(MAX_POLICY_GENERATION);

    const writing = executorHarness();
    const [key = ''] = await runToForeach(writing, 'post-fees');
    writing.steps.generations.set(RUN_ID, MAX_POLICY_GENERATION);
    writing.policy.invalidSessions.add(last);
    const write = await failure(runTask(writing.deps, itemTask(writing, 'post-fees', 0, key), signal()));
    expect(write.name).toBe(STEP_ERRORS.outcomeUnknown);
    expect(sessionsOf(writing, 'tms___postCharge')).toEqual([last]);
    expect(writing.tms.effects).toEqual([]);
    expect(writing.steps.generationMoves).toBe(0);
  });

  it('two steps that meet the 409 together move the run once, and both continue on the new session', async () => {
    const x = executorHarness();
    const keys = await runToForeach(x, 'post-fees');
    expect(keys).toHaveLength(2);
    x.policy.invalidSessions.add(RUN_ID);

    // Both charges go out on the stale session before either learns it is stale.
    const inner = x.deps.gateway;
    let arrived = 0;
    let release = (): void => undefined;
    const bothSent = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gateway: Gateway = {
      async callTool(request) {
        if (request.headers[GATEWAY_HEADERS.policySessionId] === RUN_ID) {
          arrived += 1;
          if (arrived === keys.length) release();
          await bothSent;
        }
        return inner.callTool(request);
      },
    };
    const deps = { ...x.deps, gateway };

    const outputs = await Promise.all(
      keys.map((key, index) => runTask(deps, itemTask(x, 'post-fees', index, key), signal())),
    );
    expect(outputs.map(portOf)).toEqual([DEFAULT_PORT, DEFAULT_PORT]);
    expect(x.steps.generations.get(RUN_ID)).toBe(1);
    expect(x.steps.generationMoves).toBe(1);
    expect(sessionsOf(x, 'tms___postCharge').sort()).toEqual([RUN_ID, RUN_ID, G1, G1].sort());
    for (const call of callsOf(x, 'tms___postCharge').slice(2)) {
      expect(await signedGeneration(x, call)).toBe(1);
    }
    expect([...x.tms.effects].sort()).toEqual(['charge:chg_1', 'charge:chg_2']);
  });

  it('a write the interceptor reserved before the 409 is not resent blind on the new session', async () => {
    const x = executorHarness();
    const [key = ''] = await runToForeach(x, 'post-fees');
    x.policy.sessionCheck = 'after_request_interceptor';
    x.policy.invalidSessions.add(RUN_ID);

    // The call on the new session carries the same key and meets the first call's reservation, in flight:
    // the ledger holds it back, and the step waits to reconcile like any open write.
    const first = await failure(runTask(x.deps, itemTask(x, 'post-fees', 0, key), signal()));
    expect(first.name).toBe(STEP_ERRORS.reconcilePending);
    expect(x.tms.effects).toEqual([]);
    expect(sessionsOf(x, 'tms___postCharge')).toEqual([RUN_ID, G1]);
    const keysSent = callsOf(x, 'tms___postCharge').map(
      (call) => call.headers[GATEWAY_HEADERS.idempotencyKey],
    );
    expect(new Set(keysSent).size).toBe(1);

    // After the in-flight window the next attempt goes through the ledger on the same session; the target
    // deduplicates on the key, and the charge lands once and is counted once.
    x.h.clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS + 1);
    const second = await runTask(x.deps, itemTask(x, 'post-fees', 0, key, { attempt: 1 }), signal());
    expect(portOf(second)).toBe(DEFAULT_PORT);
    expect(x.tms.effects).toEqual(['charge:chg_1']);
    expect(sessionsOf(x, 'tms___postCharge')).toEqual([RUN_ID, G1, G1]);
    expect(x.steps.generationMoves).toBe(1);
    expect(x.h.ledger.counters.get(CHARGE_COUNTER)?.sumMinor).toBe(18_000);
  });

  it('when the response interceptor sees the 409, the write closes as not sent and lands once in the same attempt', async () => {
    const x = executorHarness();
    const [key = ''] = await runToForeach(x, 'post-fees');
    x.policy.sessionCheck = 'between_interceptors';
    x.policy.invalidSessions.add(RUN_ID);

    const output = await runTask(x.deps, itemTask(x, 'post-fees', 0, key), signal());
    expect(portOf(output)).toBe(DEFAULT_PORT);
    expect(sessionsOf(x, 'tms___postCharge')).toEqual([RUN_ID, G1]);
    expect(x.tms.effects).toEqual(['charge:chg_1']);
    expect([...x.h.ledger.entries.values()].map((stored) => stored.entry)).toEqual([
      expect.objectContaining({ state: 'COMMITTED', attempts: 2 }),
    ]);
    expect(x.h.ledger.counters.get(CHARGE_COUNTER)).toMatchObject({ count: 1, sumMinor: 18_000 });
  });

  it('a 409 for a resend of a charge that landed keeps it open and counted: never denied, never counted twice', async () => {
    const x = executorHarness();
    const [first = '', second = ''] = await runToForeach(x, 'post-fees');

    // Attempt 0 posts chg_1 and its response is lost: the write is open, and its share is in the counter.
    x.tms.dropNextResponse = 'as_5xx';
    const lost = await failure(runTask(x.deps, itemTask(x, 'post-fees', 0, first), signal()));
    expect(lost.name).toBe(STEP_ERRORS.reconcilePending);
    expect(x.tms.effects).toEqual(['charge:chg_1']);
    const share = x.h.ledger.counters.get(CHARGE_COUNTER);
    if (share === undefined) throw new Error('no counter');
    // An earlier charge of 20,000 in this run: one more charge of the item size would pass the 50,000 limit.
    x.h.ledger.counters.set(CHARGE_COUNTER, {
      ...share,
      count: share.count + 1,
      sumMinor: share.sumMinor + 20_000,
    });
    const spent = share.sumMinor + 20_000;

    // After the in-flight window attempt 1 resends under the same key; the engine, between the interceptors,
    // refuses the session. While the step renews, the other item of the run charges on the new session.
    x.h.clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS + 1);
    x.policy.sessionCheck = 'between_interceptors';
    x.policy.invalidSessions.add(RUN_ID);
    let otherItem: Promise<unknown> | undefined;
    const gateway: Gateway = {
      async callTool(request) {
        const renewedResend =
          request.headers[GATEWAY_HEADERS.policySessionId] === G1 &&
          request.headers[GATEWAY_HEADERS.idempotencyKey] !== undefined &&
          otherItem === undefined;
        if (renewedResend) {
          otherItem = runTask(x.deps, itemTask(x, 'post-fees', 1, second), signal());
          await otherItem;
        }
        return x.deps.gateway.callTool(request);
      },
    };
    const resent = await failure(
      runTask({ ...x.deps, gateway }, itemTask(x, 'post-fees', 0, first, { attempt: 1 }), signal()),
    );

    // The step waits to reconcile like any open write; it does not answer `denied`.
    expect(resent.name).toBe(STEP_ERRORS.reconcilePending);
    expect(x.steps.generationMoves).toBe(1);
    // The landed charge kept its share, so the other item meets the run's limit and is denied.
    expect(await otherItem).toEqual({ port: 'denied' });
    expect(x.tms.effects).toEqual(['charge:chg_1']);
    expect(x.h.ledger.counters.get(CHARGE_COUNTER)?.sumMinor).toBe(spent);
    const entryOfFirst = () =>
      [...x.h.ledger.entries.values()].find(
        ({ entry }) =>
          entry.idempotencyKey === callsOf(x, 'tms___postCharge')[0]?.headers[GATEWAY_HEADERS.idempotencyKey],
      )?.entry;
    expect(entryOfFirst()).toMatchObject({ state: 'RESERVED', attempts: 2, resendOf: 'RESERVED' });
    // The timeline and the decision record tell one story: the engine refused the resend's session, and the
    // write's outcome is still open.
    const firstKey = callsOf(x, 'tms___postCharge')[0]?.headers[GATEWAY_HEADERS.idempotencyKey];
    expect(
      toolEvents(x, 'tms___postCharge')
        .filter((event) => event.idempotencyKey === firstKey)
        .map((event) => [event.decision, event.outcome]),
    ).toEqual([
      ['allowed', 'unknown'],
      ['denied', 'unknown'],
      ['allowed', 'unknown'],
    ]);
    expect(x.h.objects.decisions).toContainEqual(
      expect.objectContaining({
        tool: 'tms___postCharge',
        effect: 'deny',
        source: 'policy_engine',
        reason: 'policy_session_invalidated',
      }),
    );

    // The next attempt, once nothing can be in flight, resends on the new session: the target answers with
    // chg_1, and the charge is committed without a second effect or a second count.
    x.h.clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS + 1);
    const settled = await runTask(x.deps, itemTask(x, 'post-fees', 0, first, { attempt: 2 }), signal());
    expect(portOf(settled)).toBe(DEFAULT_PORT);
    expect(x.tms.effects).toEqual(['charge:chg_1']);
    expect(entryOfFirst()).toMatchObject({ state: 'COMMITTED', attempts: 3 });
    expect(x.h.ledger.counters.get(CHARGE_COUNTER)?.sumMinor).toBe(spent);
  });

  it('a policy denial of a resend of a charge that landed is recorded as denied, with the write left open', async () => {
    const x = executorHarness();
    const [key = ''] = await runToForeach(x, 'post-fees');

    // Attempt 0 posts chg_1 and its response is lost.
    x.tms.dropNextResponse = 'as_5xx';
    const lost = await failure(runTask(x.deps, itemTask(x, 'post-fees', 0, key), signal()));
    expect(lost.name).toBe(STEP_ERRORS.reconcilePending);
    const share = x.h.ledger.counters.get(CHARGE_COUNTER)?.sumMinor;

    // After the window attempt 1 resends under the same key, and the engine now denies the charge.
    x.h.clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS + 1);
    x.policy.denyChargesAbove = 0;
    const denied = await failure(runTask(x.deps, itemTask(x, 'post-fees', 0, key, { attempt: 1 }), signal()));
    // Not the `denied` port: an earlier attempt may have landed, so the step waits to reconcile.
    expect(denied.name).toBe(STEP_ERRORS.reconcilePending);
    const refusal = toolEvents(x, 'tms___postCharge').at(-1);
    expect(refusal).toMatchObject({
      decision: 'denied',
      determiningPolicies: ['policy_engine'],
      outcome: 'unknown',
      reading: expect.stringMatching(/denied this resend/),
    });
    const record = x.h.objects.decisions.at(-1);
    expect(record).toMatchObject({ tool: 'tms___postCharge', effect: 'deny', source: 'policy_engine' });
    expect([...x.h.ledger.entries.values()].map(({ entry }) => entry)).toEqual([
      expect.objectContaining({ state: 'RESERVED', attempts: 2, resendOf: 'RESERVED' }),
    ]);
    expect(x.h.ledger.counters.get(CHARGE_COUNTER)?.sumMinor).toBe(share);

    // Once the engine allows it again, the next attempt resends and the charge is committed once.
    x.policy.denyChargesAbove = Number.POSITIVE_INFINITY;
    x.h.clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS + 1);
    const settled = await runTask(x.deps, itemTask(x, 'post-fees', 0, key, { attempt: 2 }), signal());
    expect(portOf(settled)).toBe(DEFAULT_PORT);
    expect(x.tms.effects).toEqual(['charge:chg_1']);
    expect(x.h.ledger.counters.get(CHARGE_COUNTER)?.sumMinor).toBe(share);
  });

  it('a new session restarts the policy engine’s history, but not the ledger’s durable limit', async () => {
    /** A run whose earlier charges took 40,000 of its 50,000 in both layers, on the session of generation 0. */
    const spentRun = async (withLedgerCounter: boolean) => {
      const x = executorHarness();
      const [key = ''] = await runToForeach(x, 'post-fees');
      const binding = x.bundle.toolBindings.find((candidate) => candidate.stepId === 'post-fees');
      expect(binding?.limits[tool('tms___postCharge')]).toEqual({ sumMinor: 50_000 });
      x.policy.sessionFeeLimitMinor = 50_000;
      x.policy.sessionFees.set(RUN_ID, 40_000);
      if (withLedgerCounter) {
        x.h.ledger.counters.set(CHARGE_COUNTER, {
          tenantId: TENANT,
          environment: 'test',
          runId: RUN_ID,
          tool: tool('tms___postCharge'),
          count: 2,
          sumMinor: 40_000,
          updatedAt: x.h.clock.now().toISOString(),
          expiresAt: Math.floor(x.h.clock.now().getTime() / 1000) + 86_400,
        });
      }
      // A temporal policy changes, which invalidates the session.
      x.policy.invalidSessions.add(RUN_ID);
      const output = await runTask(x.deps, itemTask(x, 'post-fees', 0, key), signal());
      return { x, output };
    };

    // The engine alone forgets the 40,000 with the old session and would let another 18,000 through.
    const engineOnly = await spentRun(false);
    expect(portOf(engineOnly.output)).toBe(DEFAULT_PORT);
    expect(engineOnly.x.policy.sessionFees.get(G1)).toBe(18_000);

    // The ledger's counter is the run's, not the session's: on the new session the charge is still refused.
    const { x, output } = await spentRun(true);
    expect(output).toEqual({ port: 'denied' });
    expect(x.tms.effects).toEqual([]);
    expect(sessionsOf(x, 'tms___postCharge')).toEqual([RUN_ID, G1]);
    const refusal = x.events.findLast((event) => event.type === 'tool.called');
    expect(refusal).toMatchObject({
      tool: 'tms___postCharge',
      decision: 'denied',
      determiningPolicies: ['interceptor:ledger.limit_exceeded'],
    });
    expect(x.h.ledger.counters.get(CHARGE_COUNTER)?.sumMinor).toBe(40_000);
  });
});

describe('an agent session whose policy session the gateway refused', () => {
  const INVESTIGATION = {
    cause: 'The booking carried the tare weight.',
    evidence: ['evt_1'],
    customerNote: 'We corrected the weights.',
  };
  const answer = (fields: JsonObject) => ({
    statusCode: 200,
    body: JSON.stringify({
      v: AGENT_INVOCATION_VERSION,
      stopReason: 'completed',
      usage: [],
      toolCalls: [],
      contextRefs: [],
      ...fields,
    }),
  });
  /** What the host answers when the gateway refused the session: no output, the refused call on record. */
  const refused = answer({
    stopReason: 'error',
    toolCalls: [{ tool: 'tms___getShipment', decision: 'denied', latencyMs: 5 }],
    error: { code: 'policy_session_invalidated', message: 'The gateway refused the policy session.' },
  });
  const completed = answer({ output: INVESTIGATION });

  /** An agent host that gives the answers in order and records every invocation. */
  function host(...answers: { statusCode: number; body: string }[]) {
    const requests: AgentRuntimeRequest[] = [];
    const runtime: AgentRuntime = {
      async invoke(request) {
        requests.push(request);
        const next = answers[Math.min(requests.length, answers.length) - 1];
        if (next === undefined) throw new Error('no answer scripted');
        return next;
      },
    };
    return { runtime, requests };
  }

  /** The generation the run context of an invocation carries, verified as the agent host verifies it. */
  async function invokedGeneration(x: ExecutorHarness, request: AgentRuntimeRequest | undefined) {
    const invocation = AgentInvocationSchema.parse(JSON.parse(request?.payload ?? 'null'));
    const verified = await verifyRunContext(
      publicKeyVerifier(runContextKeys.publicKey),
      x.h.clock,
      invocation.runContext,
      { issuer: ISSUER, tenantId: TENANT, environment: 'test' },
    );
    if (!verified.ok) throw new Error(`the host would refuse the run context: ${verified.reason}`);
    return verified.claims.gen;
  }

  async function readyForInvestigation(x: ExecutorHarness): Promise<void> {
    for (const id of ['extract', 'booking', 'validate']) await runTask(x.deps, stepTask(x, id), signal());
  }

  it('moves the generation once and invokes the host again with a run context of the new one', async () => {
    const { runtime, requests } = host(refused, completed);
    const x = executorHarness({ agentRuntime: runtime });
    await readyForInvestigation(x);

    const output = await runTask(x.deps, stepTask(x, 'investigate'), signal());
    expect(portOf(output)).toBe(DEFAULT_PORT);
    expect(requests).toHaveLength(2);
    expect(await invokedGeneration(x, requests[0])).toBe(0);
    expect(await invokedGeneration(x, requests[1])).toBe(1);
    expect(x.steps.generations.get(RUN_ID)).toBe(1);
    expect(x.steps.generationMoves).toBe(1);
    // The refused call is on the timeline as not called.
    expect(x.events).toContainEqual(
      expect.objectContaining({
        type: 'tool.called',
        lane: 'agent',
        decision: 'denied',
        outcome: 'not_called',
      }),
    );
  });

  it('fails as Retryable when the renewed session is refused as well: one move per invocation', async () => {
    const { runtime, requests } = host(refused, refused, completed);
    const x = executorHarness({ agentRuntime: runtime });
    await readyForInvestigation(x);

    const error = await failure(runTask(x.deps, stepTask(x, 'investigate'), signal()));
    expect(error.name).toBe(STEP_ERRORS.retryable);
    expect(error.message).toMatch(/^policy_session_invalidated:/);
    expect(requests).toHaveLength(2);
    expect(x.steps.generations.get(RUN_ID)).toBe(1);
    expect(x.steps.steps.has(`${RUN_ID}#steps/investigate`)).toBe(false);
  });

  it('at the bound fails the step for good without invoking the host again', async () => {
    const { runtime, requests } = host(refused, completed);
    const x = executorHarness({ agentRuntime: runtime });
    await readyForInvestigation(x);
    x.steps.generations.set(RUN_ID, MAX_POLICY_GENERATION);

    const error = await failure(runTask(x.deps, stepTask(x, 'investigate'), signal()));
    expect(error.name).toBe(STEP_ERRORS.fatal);
    expect(isRetryableStepError(error.name)).toBe(false);
    expect(requests).toHaveLength(1);
    expect(await invokedGeneration(x, requests[0])).toBe(MAX_POLICY_GENERATION);
    expect(x.steps.generationMoves).toBe(0);
  });
});
