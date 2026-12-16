import {
  approvalTokenObjectKey,
  DEFAULT_PORT,
  GATEWAY_HEADERS,
  type JsonObject,
  STEP_ERRORS,
} from '@bosun/contracts';
import { DEFAULT_IN_FLIGHT_SECONDS, isRetryableStepError } from '@bosun/core';
import { describe, expect, it } from 'vitest';
import { approvalToken, RUN_ID, TENANT } from '../../interceptor/test/support/fixtures.ts';
import { runTask } from '../src/dispatch.ts';
import {
  executorHarness,
  failure,
  itemTask,
  PRICES,
  portOf,
  runToForeach,
  signal,
  stepTask,
  taskInput,
  toolOutcomes,
} from './support/harness.ts';

describe('the manifest run through the gateway and both interceptors', () => {
  it('extracts, reads the booking, applies the rules and posts one fee per container', async () => {
    const x = executorHarness();
    const keys = await runToForeach(x, 'post-fees');
    expect(keys).toHaveLength(2);
    expect(x.steps.steps.get(`${RUN_ID}#steps/validate`)?.port).toBe('discrepancy');
    for (const [index, key] of keys.entries()) {
      expect(portOf(await runTask(x.deps, itemTask(x, 'post-fees', index, key), signal()))).toBe(
        DEFAULT_PORT,
      );
    }
    expect(x.tms.effects).toEqual(['charge:chg_1', 'charge:chg_2']);

    const charge = x.gatewayCalls.find((call) => call.name === 'tms___postCharge');
    expect(Object.keys(charge?.headers ?? {}).sort()).toEqual(
      [
        'authorization',
        GATEWAY_HEADERS.runContext,
        GATEWAY_HEADERS.stepId,
        GATEWAY_HEADERS.policySessionId,
        GATEWAY_HEADERS.idempotencyKey,
        'traceparent',
      ].sort(),
    );
    expect(charge?.headers.authorization).toBe('Bearer opaque-token-step');
    expect(charge?.headers.traceparent).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
    // The interceptor writes the derived key into the arguments the target receives.
    expect(x.tms.calls.find((call) => call.name === 'tms___postCharge')?.args.idempotencyKey).toBe(
      charge?.headers[GATEWAY_HEADERS.idempotencyKey],
    );

    const types = x.events.map((event) => event.type);
    expect(types[0]).toBe('run.started');
    expect(types.filter((type) => type === 'run.started')).toHaveLength(1);
    const seqs = x.events.map((event) => event.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(x.steps.head?.type).toBe('tool.write');

    const finished = await runTask(x.deps, taskInput(x, { task: 'finish', outcome: 'completed' }), signal());
    expect(finished).toEqual({ outcome: 'completed' });
    const completed = x.events.at(-1);
    expect(completed?.type).toBe('run.completed');
    expect(completed !== undefined && 'auditHash' in completed ? completed.auditHash : undefined).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  it('a repeated task after the step completed answers the recorded port and calls nothing', async () => {
    const x = executorHarness();
    const [key = ''] = await runToForeach(x, 'post-fees');
    await runTask(x.deps, itemTask(x, 'post-fees', 0, key), signal());
    const calls = x.gatewayCalls.length;
    const again = await runTask(x.deps, itemTask(x, 'post-fees', 0, key, { attempt: 1 }), signal());
    expect(portOf(again)).toBe(DEFAULT_PORT);
    expect(x.gatewayCalls).toHaveLength(calls);
  });

  it('a duplicate delivery of the same tool call dispatches once: the second is a ledger replay', async () => {
    const x = executorHarness();
    const [key = ''] = await runToForeach(x, 'post-fees');
    await runTask(x.deps, itemTask(x, 'post-fees', 0, key), signal());
    // The step record is lost (or a second invocation races the first): the call goes out again.
    x.steps.steps.delete(`${RUN_ID}#steps/post-fees/items/0`);
    await runTask(x.deps, itemTask(x, 'post-fees', 0, key, { attempt: 1 }), signal());
    expect(x.gatewayCalls.filter((call) => call.name === 'tms___postCharge')).toHaveLength(2);
    expect(x.tms.effects).toEqual(['charge:chg_1']);
    expect(toolOutcomes(x.events).filter((line) => line.startsWith('tms___postCharge'))).toEqual([
      'tms___postCharge:succeeded',
      'tms___postCharge:replayed',
    ]);
  });

  it('a policy denial answers the port denied; after approval the approved lane runs that exact call once', async () => {
    const x = executorHarness();
    const [key = ''] = await runToForeach(x, 'post-fees');
    x.policy.denyChargesAbove = 10_000;
    const denied = await runTask(x.deps, itemTask(x, 'post-fees', 0, key), signal());
    expect(denied).toEqual({ port: 'denied' });
    expect(x.tms.effects).toEqual([]);

    const opened = await runTask(
      x.deps,
      taskInput(x, {
        task: 'approval',
        stepId: 'post-fees',
        statePath: 'steps/post-fees/items/0',
        item: { index: 0, key },
        origin: 'policy_denial',
        stage: 'first',
        taskToken: 'task-token-1',
      }),
      signal(),
    );
    const [request] = x.approvals;
    if (request === undefined) throw new Error('no approval request was sent');
    expect(opened).toEqual({ approvalId: request.approvalId });
    expect(request).toMatchObject({
      origin: 'policy_denial',
      requiredRole: 'ops-approver',
      escalateTo: 'finance-approver',
      authoredBy: 'user-author',
      requestedBy: 'user-ops',
      taskToken: 'task-token-1',
      amount: { amountMinor: 18_000, currency: 'EUR' },
      itemKey: key,
    });
    expect(x.events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['approval.requested', 'run.parked']),
    );

    // The approver approves; the control plane leaves the token where the executor reads it.
    x.policy.denyChargesAbove = Number.POSITIVE_INFINITY;
    const approvalId = request.approvalId;
    const token = await approvalToken(x.h.clock, { ah: request.actionHash, aid: approvalId });
    x.h.objects.objects.set(approvalTokenObjectKey(TENANT, 'test', RUN_ID, approvalId), token);
    const approved = await runTask(
      x.deps,
      itemTask(x, 'post-fees', 0, key, { lane: 'approved', approvalId }),
      signal(),
    );
    expect(portOf(approved)).toBe(DEFAULT_PORT);
    expect(x.tms.effects).toEqual(['charge:chg_1']);
    const last = x.gatewayCalls.at(-1);
    expect(last?.headers[GATEWAY_HEADERS.approvalToken]).toBe(token);
    expect(last?.headers.authorization).toBe('Bearer opaque-token-approved');
  });

  it('an escalated approval asks the escalation role under the same approval id', async () => {
    const x = executorHarness();
    const [key = ''] = await runToForeach(x, 'post-fees');
    x.policy.denyChargesAbove = 10_000;
    await runTask(x.deps, itemTask(x, 'post-fees', 0, key), signal());
    const approval = (stage: string, taskToken: string) =>
      taskInput(x, {
        task: 'approval',
        stepId: 'post-fees',
        statePath: 'steps/post-fees/items/0',
        item: { index: 0, key },
        origin: 'policy_denial',
        stage,
        taskToken,
      });
    await runTask(x.deps, approval('first', 'token-first'), signal());
    await runTask(x.deps, approval('escalated', 'token-escalated'), signal());
    const [first, escalated] = x.approvals;
    expect(escalated?.approvalId).toBe(first?.approvalId);
    expect(escalated?.requiredRole).toBe('finance-approver');
    expect(escalated?.taskToken).toBe('token-escalated');
  });

  it('the approved lane without a stored token is refused before any call', async () => {
    const x = executorHarness();
    const [key = ''] = await runToForeach(x, 'post-fees');
    const calls = x.gatewayCalls.length;
    const error = await failure(
      runTask(
        x.deps,
        itemTask(x, 'post-fees', 0, key, { lane: 'approved', approvalId: 'apr_01JF4ZKB7T0R2W4Y6A8C1E3G5J' }),
        signal(),
      ),
    );
    expect(error.name).toBe(STEP_ERRORS.policyDenied);
    expect(x.gatewayCalls).toHaveLength(calls);
  });
});

describe('failure classes map to the step errors the state machine catches', () => {
  it('never retries Bosun.OutcomeUnknown: a lost response of a write without a key parks it, once', async () => {
    const x = executorHarness();
    await runToForeach(x, 'post-fees');
    x.tms.dropNextResponse = 'as_5xx';
    const error = await failure(runTask(x.deps, stepTask(x, 'notify-team'), signal()));
    expect(error.name).toBe(STEP_ERRORS.outcomeUnknown);
    expect(isRetryableStepError(error.name)).toBe(false);
    const sent = () => x.tms.effects.filter((effect) => effect.startsWith('slack'));
    expect(sent()).toHaveLength(1);
    expect(x.gatewayCalls.filter((call) => call.name === 'slack___postMessage')).toHaveLength(1);

    // Even if the task were run again, the ledger answers "unknown" and the message is not sent twice.
    const again = await failure(runTask(x.deps, stepTask(x, 'notify-team', { attempt: 1 }), signal()));
    expect(again.name).toBe(STEP_ERRORS.outcomeUnknown);
    expect(sent()).toHaveLength(1);

    // The state machine parks it for a person, with what the operator needs to reconcile.
    const parked = await runTask(
      x.deps,
      taskInput(x, {
        task: 'operator',
        stepId: 'notify-team',
        statePath: 'steps/notify-team',
        reason: 'outcome_unknown',
        taskToken: 'operator-token',
      }),
      signal(),
    );
    expect(parked).toEqual({ parked: true });
    expect(x.operators[0]).toMatchObject({
      kind: 'operator',
      reason: 'outcome_unknown',
      tool: 'slack___postMessage',
      ledgerState: 'UNKNOWN',
      taskToken: 'operator-token',
    });
  });

  it('a lost response (5xx after commit) ends as reconciled, not repeated', async () => {
    const x = executorHarness();
    const [key = ''] = await runToForeach(x, 'correct-weight');
    x.tms.dropNextResponse = 'as_5xx';
    const first = await failure(runTask(x.deps, itemTask(x, 'correct-weight', 0, key), signal()));
    // Open, not failed: the state machine waits out the in-flight window, then the next attempt goes through
    // the ledger, which asks for the lookup instead of a resend.
    expect(first.name).toBe(STEP_ERRORS.reconcilePending);
    x.h.clock.advanceSeconds(reconcileRetryIntervalSeconds(x));
    const output = await runTask(x.deps, itemTask(x, 'correct-weight', 0, key, { attempt: 1 }), signal());
    expect(portOf(output)).toBe(DEFAULT_PORT);
    expect(x.tms.effects.filter((effect) => effect.startsWith('weight:'))).toEqual([
      'weight:MSKU1234565=21500',
    ]);
    expect(toolOutcomes(x.events).filter((line) => !line.startsWith('tms___getShipment'))).toEqual([
      'tms___correctWeight:unknown',
      // The ledger asked for the lookup: still open, and nothing was sent.
      'tms___correctWeight:unknown',
      'tms___findChange:succeeded',
      'tms___correctWeight:replayed',
    ]);
  });

  it('a write still open on the last attempt is parked, then reconciled on the operator retry', async () => {
    const x = executorHarness();
    const [key = ''] = await runToForeach(x, 'correct-weight');
    // The response is lost and every reconcile read fails, so no attempt can settle the write.
    x.tms.dropNextResponse = 'as_5xx';
    x.tms.lookupUnavailable = true;
    for (const attempt of [0, 1, 2]) {
      const error = await failure(
        runTask(x.deps, itemTask(x, 'correct-weight', 0, key, { attempt }), signal()),
      );
      expect(error.name).toBe(STEP_ERRORS.reconcilePending);
      x.h.clock.advanceSeconds(reconcileRetryIntervalSeconds(x));
    }
    const last = await failure(
      runTask(x.deps, itemTask(x, 'correct-weight', 0, key, { attempt: 3 }), signal()),
    );
    x.tms.lookupUnavailable = false;
    expect(last.name).toBe(STEP_ERRORS.outcomeUnknown);
    expect([...x.h.ledger.entries.values()].map((stored) => stored.entry.state)).toEqual(['UNKNOWN']);

    // The operator chose "retry" later: the lookup finds the change, and nothing is sent twice.
    x.h.clock.advanceSeconds(DEFAULT_IN_FLIGHT_SECONDS);
    const retried = await runTask(x.deps, itemTask(x, 'correct-weight', 0, key), signal());
    expect(portOf(retried)).toBe(DEFAULT_PORT);
    expect(x.tms.effects.filter((effect) => effect.startsWith('weight:'))).toHaveLength(1);
    expect([...x.h.ledger.entries.values()].map((stored) => stored.entry.state)).toEqual(['COMMITTED']);
  });

  it('on the last attempt an open write is parked as UNKNOWN for a person', async () => {
    const x = executorHarness();
    const [key = ''] = await runToForeach(x, 'post-fees');
    x.tms.dropNextResponse = 'as_error_result';
    const error = await failure(runTask(x.deps, itemTask(x, 'post-fees', 0, key, { attempt: 3 }), signal()));
    expect(error.name).toBe(STEP_ERRORS.outcomeUnknown);
    const states = [...x.h.ledger.entries.values()].map((stored) => stored.entry.state);
    expect(states).toEqual(['UNKNOWN']);
  });

  it('before the last attempt a native write is resent with its key and lands once', async () => {
    const x = executorHarness();
    const [key = ''] = await runToForeach(x, 'post-fees');
    x.tms.dropNextResponse = 'as_5xx';
    const first = await failure(runTask(x.deps, itemTask(x, 'post-fees', 0, key), signal()));
    expect(first.name).toBe(STEP_ERRORS.reconcilePending);
    x.h.clock.advanceSeconds(reconcileRetryIntervalSeconds(x));
    const second = await runTask(x.deps, itemTask(x, 'post-fees', 0, key, { attempt: 1 }), signal());
    expect(portOf(second)).toBe(DEFAULT_PORT);
    expect(x.tms.effects).toEqual(['charge:chg_1']);
  });

  it('maps a throttled gateway to Bosun.Throttled and an unanswered read to Bosun.Retryable', async () => {
    const throttled = executorHarness();
    await runToForeach(throttled, 'post-fees');
    const t = await failure(
      runTask(
        {
          ...throttled.deps,
          gateway: { callTool: async () => ({ kind: 'transport', status: 429, timedOut: false }) },
        },
        stepTask(throttled, 'notify-team'),
        signal(),
      ),
    );
    expect(t.name).toBe(STEP_ERRORS.throttled);

    const silent = executorHarness();
    await runTask(silent.deps, stepTask(silent, 'extract'), signal());
    const r = await failure(
      runTask(
        { ...silent.deps, gateway: { callTool: async () => ({ kind: 'transport', timedOut: true }) } },
        stepTask(silent, 'booking'),
        signal(),
      ),
    );
    expect(r.name).toBe(STEP_ERRORS.retryable);
  });

  it('a denied read answers the port denied, which the state machine routes to its failure state', async () => {
    const x = executorHarness();
    await runTask(x.deps, stepTask(x, 'extract'), signal());
    const denying = {
      ...x.deps,
      gateway: {
        callTool: async () => ({
          kind: 'result' as const,
          result: { content: [{ type: 'text', text: 'Tool Execution Denied' }], isError: true },
        }),
      },
    };
    expect(await runTask(denying, stepTask(x, 'booking'), signal())).toEqual({ port: 'denied' });
  });

  it('an error result of a read fails the step as Bosun.Retryable, not as a denial', async () => {
    const x = executorHarness();
    await runTask(x.deps, stepTask(x, 'extract'), signal());
    const result: JsonObject = { content: [{ type: 'text', text: '{"code":"UPSTREAM"}' }], isError: true };
    const failing = { ...x.deps, gateway: { callTool: async () => ({ kind: 'result' as const, result }) } };
    const error = await failure(runTask(failing, stepTask(x, 'booking'), signal()));
    expect(error.name).toBe(STEP_ERRORS.retryable);
  });

  it('maps a spent budget, a passed deadline and an invalid task, each before any call', async () => {
    const budget = executorHarness();
    await runToForeach(budget, 'post-fees');
    budget.steps.cost = { spentMicroUsd: 1_000_000, reservedMicroUsd: 0 };
    const calls = budget.gatewayCalls.length;
    const priced = { ...budget.deps, prices: { ...PRICES, toolCallMicroUsd: 1 } };
    const b = await failure(runTask(priced, stepTask(budget, 'notify-team'), signal()));
    expect(b.name).toBe(STEP_ERRORS.budgetExceeded);
    expect(budget.gatewayCalls).toHaveLength(calls);

    const late = executorHarness();
    late.h.clock.advanceSeconds(72 * 3600);
    const d = await failure(runTask(late.deps, stepTask(late, 'booking'), signal()));
    expect(d.name).toBe(STEP_ERRORS.deadlineExceeded);
    expect(late.gatewayCalls).toHaveLength(0);

    const fatal = await failure(runTask(late.deps, { task: 'step' }, signal()));
    expect(fatal.name).toBe(STEP_ERRORS.fatal);
    expect(isRetryableStepError(fatal.name)).toBe(false);
  });
});

/**
 * The wait the compiled state machine puts before retrying an open write, read from the bundle's definition,
 * so these tests follow the timing that runs in production rather than a copy of it.
 */
function reconcileRetryIntervalSeconds(x: ReturnType<typeof executorHarness>): number {
  const definition = JSON.stringify(x.bundle.stateMachine);
  const rule = new RegExp(
    `"ErrorEquals":\\["${STEP_ERRORS.reconcilePending}"\\],"IntervalSeconds":(\\d+)`,
  ).exec(definition);
  const seconds = Number(rule?.[1]);
  expect(seconds).toBeGreaterThan(DEFAULT_IN_FLIGHT_SECONDS);
  return seconds;
}
