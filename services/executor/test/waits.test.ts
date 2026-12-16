import { type JsonObject, type RunEvent, STEP_ERRORS } from '@bosun/contracts';
import { foldRunEvents } from '@bosun/core';
import { describe, expect, it } from 'vitest';
import { allStates } from '../../../libs/core/test/support/asl-checker.ts';
import { stepOf } from '../../../libs/core/test/support/fixtures.ts';
import { RUN_ID } from '../../interceptor/test/support/fixtures.ts';
import { runTask } from '../src/dispatch.ts';
import {
  type ExecutorHarness,
  executorHarness,
  failure,
  itemTask,
  runToForeach,
  signal,
  stepTask,
  taskInput,
} from './support/harness.ts';

/**
 * The end of a wait (D-038): the `wait_end` task the state machine runs between a wait and the Choice that
 * routes on its answer, and the expiry the escalated stage reports. Production emits these events from here
 * only, so what the timeline and the projected status say about a wait rests on these tests.
 */

const CARLA = 'user-carla';

/** Where the first element of `post-fees` runs, as the compiled `Map` names it. */
const firstFee = (key: string): JsonObject => ({
  stepId: 'post-fees',
  statePath: 'steps/post-fees/items/0',
  item: { index: 0, key },
});

/** The approval task of a stage, for the first fee's denied charge. */
const approvalTask = (x: ExecutorHarness, key: string, stage: 'first' | 'escalated') =>
  taskInput(x, {
    task: 'approval',
    ...firstFee(key),
    origin: 'policy_denial',
    stage,
    taskToken: `token-${stage}`,
  });

/** The task the compiled definition starts after a wait, with what the wait answered. */
const waitEndTask = (x: ExecutorHarness, where: JsonObject, ended: JsonObject) =>
  taskInput(x, { task: 'wait_end', ...where, ended });

/** Runs to the first fee, has policy deny its charge, and opens the first stage of its approval. */
async function deniedFee(x: ExecutorHarness): Promise<{ key: string; approvalId: string }> {
  const [key = ''] = await runToForeach(x, 'post-fees');
  x.policy.denyChargesAbove = 10_000;
  expect(await runTask(x.deps, itemTask(x, 'post-fees', 0, key), signal())).toEqual({ port: 'denied' });
  const before = x.events.length;
  await runTask(x.deps, approvalTask(x, key, 'first'), signal());
  // The first stage asks and parks; nothing has expired yet.
  expect(x.events.slice(before).map((event) => event.type)).toEqual(['approval.requested', 'run.parked']);
  // The park names the element, as the record of its end will.
  expect(x.events.at(-1)).toMatchObject({ type: 'run.parked', stepId: 'post-fees', itemKey: key });
  const approvalId = x.approvals.at(-1)?.approvalId;
  if (approvalId === undefined) throw new Error('no approval request was sent');
  return { key, approvalId };
}

const statusOf = (events: readonly RunEvent[]) => foldRunEvents(RUN_ID, events).run?.status;

describe('the end of an approval wait', () => {
  it('records the decision with its decider for the element, then the resume, and decides nothing', async () => {
    const x = executorHarness();
    const { key, approvalId } = await deniedFee(x);
    expect(statusOf(x.events)).toBe('parked');
    const before = x.events.length;
    const calls = x.gatewayCalls.length;
    const records = x.steps.steps.size;

    const answer = await runTask(
      x.deps,
      waitEndTask(x, firstFee(key), {
        by: 'approval',
        result: { decision: 'approved', approvalId, decidedBy: CARLA },
      }),
      signal(),
    );
    expect(answer).toEqual({ recorded: ['approval.decided', 'run.resumed'] });
    const [decided, resumed, ...more] = x.events.slice(before);
    expect(more).toEqual([]);
    expect(decided).toMatchObject({
      type: 'approval.decided',
      stepId: 'post-fees',
      itemKey: key,
      approvalId,
      verdict: 'approve',
      decidedBy: CARLA,
    });
    expect(resumed).toMatchObject({ type: 'run.resumed', stepId: 'post-fees', itemKey: key });
    expect(resumed?.seq).toBeGreaterThan(decided?.seq ?? Number.POSITIVE_INFINITY);
    // The projected run is no longer parked once the wait is over.
    expect(statusOf(x.events)).toBe('running');
    // It only records: no call, no request, no step record, so the Choice routes on the wait's own answer.
    expect(x.gatewayCalls).toHaveLength(calls);
    expect(x.approvals).toHaveLength(1);
    expect(x.operators).toEqual([]);
    expect(x.steps.steps.size).toBe(records);
  });

  it('records a rejection as the verdict "reject"', async () => {
    const x = executorHarness();
    const { key, approvalId } = await deniedFee(x);
    const before = x.events.length;
    await runTask(
      x.deps,
      waitEndTask(x, firstFee(key), {
        by: 'approval',
        result: { decision: 'rejected', approvalId, decidedBy: CARLA },
      }),
      signal(),
    );
    expect(x.events.slice(before)).toMatchObject([
      { type: 'approval.decided', itemKey: key, approvalId, verdict: 'reject', decidedBy: CARLA },
      { type: 'run.resumed', stepId: 'post-fees' },
    ]);
  });

  it('reports the first expiry when the escalated stage opens, under the same id, before it asks again', async () => {
    const x = executorHarness();
    const { key, approvalId } = await deniedFee(x);
    const before = x.events.length;
    await runTask(x.deps, approvalTask(x, key, 'escalated'), signal());
    expect(x.approvals.at(-1)).toMatchObject({ stage: 'escalated', attempt: 0 });
    expect(x.events.slice(before)).toMatchObject([
      {
        type: 'approval.expired',
        stepId: 'post-fees',
        itemKey: key,
        approvalId,
        escalatedTo: 'finance-approver',
      },
      { type: 'approval.requested', itemKey: key, approvalId, requiredRole: 'finance-approver' },
      { type: 'run.parked', reason: 'approval', stepId: 'post-fees', itemKey: key },
    ]);
    // Still waiting: the request moved, it did not end.
    expect(statusOf(x.events)).toBe('parked');
  });

  it('records the last expiry under the id the denied call’s request was opened with, then the resume', async () => {
    const x = executorHarness();
    const { key, approvalId } = await deniedFee(x);
    await runTask(x.deps, approvalTask(x, key, 'escalated'), signal());
    const before = x.events.length;
    const answer = await runTask(
      x.deps,
      waitEndTask(x, firstFee(key), { by: 'expiry', origin: 'policy_denial' }),
      signal(),
    );
    expect(answer).toEqual({ recorded: ['approval.expired', 'run.resumed'] });
    const [expired, resumed] = x.events.slice(before);
    expect(expired).toMatchObject({
      type: 'approval.expired',
      stepId: 'post-fees',
      itemKey: key,
      approvalId,
    });
    // Nobody is left to ask: the request ended.
    expect(expired).not.toHaveProperty('escalatedTo');
    expect(resumed).toMatchObject({ type: 'run.resumed', stepId: 'post-fees', itemKey: key });
  });

  async function openGate() {
    const x = executorHarness({
      changeSpec: (spec) => {
        spec.steps.splice(5, 0, {
          id: 'release-gate',
          kind: 'approval',
          when: 'validate.discrepancy',
          approval: { role: 'ops-approver', expires: 'PT2H' },
          input: { reference: '{{trigger.shipmentRef}}' },
        });
        stepOf(spec, 'post-fees').when = 'release-gate.approved';
      },
    });
    for (const id of ['extract', 'booking', 'validate']) await runTask(x.deps, stepTask(x, id), signal());
    const gate = { stepId: 'release-gate', statePath: 'steps/release-gate' };
    await runTask(
      x.deps,
      taskInput(x, { task: 'approval', ...gate, origin: 'gate', stage: 'first', taskToken: 'token-gate' }),
      signal(),
    );
    const opened = x.approvals.at(-1);
    expect(opened).toMatchObject({ origin: 'gate', stepId: 'release-gate' });
    const record = () => foldRunEvents(RUN_ID, x.events).steps.find((s) => s.stepId === gate.stepId);
    return { x, gate, opened, record };
  }

  it.each(['approved', 'rejected'])('projects the %s port of a standalone gate', async (decision) => {
    const { x, gate, opened, record } = await openGate();
    expect(record()).toMatchObject({ kind: 'approval', status: 'waiting' });
    if (!opened) throw new Error('missing gate request');
    const answer = waitEndTask(x, gate, {
      by: 'approval',
      result: { approvalId: opened.approvalId, decision, decidedBy: CARLA },
    });
    await runTask(x.deps, answer, signal());
    const first = record();
    expect(first).toMatchObject({ status: 'completed', port: decision });
    x.h.clock.advanceSeconds(2);
    await runTask(x.deps, answer, signal());
    expect(record()).toEqual(first);
  });

  it('records the last expiry of an approval step under the id its gate was opened with', async () => {
    const { x, gate, opened, record } = await openGate();
    const before = x.events.length;
    await runTask(x.deps, waitEndTask(x, gate, { by: 'expiry', origin: 'gate' }), signal());
    expect(record()).toMatchObject({ status: 'failed' });
    expect(x.events.slice(before)).toMatchObject([
      { type: 'approval.expired', stepId: 'release-gate', approvalId: opened?.approvalId },
      { type: 'run.resumed', stepId: 'release-gate' },
    ]);
    // A step outside a foreach names no element, on the park and on its end alike.
    const waits = x.events.filter((event) => event.type === 'run.parked' || event.type === 'run.resumed');
    expect(waits.map((event) => event.type)).toEqual(['run.parked', 'run.resumed']);
    for (const event of waits) expect(event).not.toHaveProperty('itemKey');
  });
});

describe('the end of an operator wait', () => {
  const answered = (x: ExecutorHarness, decision: string) =>
    waitEndTask(
      x,
      { stepId: 'notify-team', statePath: 'steps/notify-team' },
      { by: 'operator', result: { decision } },
    );
  const park = (x: ExecutorHarness, attempt: number) =>
    taskInput(x, {
      task: 'operator',
      stepId: 'notify-team',
      statePath: 'steps/notify-team',
      reason: 'outcome_unknown',
      taskToken: `operator-token-${attempt}`,
      attempt,
    });
  const shape = (event: RunEvent) => [
    event.type,
    'stepId' in event ? event.stepId : undefined,
    'reason' in event ? event.reason : undefined,
  ];
  const parkedNotifyTeam = async (): Promise<ExecutorHarness> => {
    const x = executorHarness();
    await runToForeach(x, 'post-fees');
    x.tms.dropNextResponse = 'as_5xx';
    expect((await failure(runTask(x.deps, stepTask(x, 'notify-team'), signal()))).name).toBe(
      STEP_ERRORS.outcomeUnknown,
    );
    return x;
  };

  it('records the resume alone, whatever the operator answered', async () => {
    const x = await parkedNotifyTeam();
    for (const decision of ['retry', 'continue', 'abandon']) {
      const before = x.events.length;
      await runTask(x.deps, park(x, 0), signal());
      expect(await runTask(x.deps, answered(x, decision), signal())).toEqual({ recorded: ['run.resumed'] });
      expect(x.events.slice(before).map(shape), decision).toEqual([
        ['run.parked', 'notify-team', 'operator'],
        ['run.resumed', 'notify-team', undefined],
      ]);
      // Not a foreach: the wait is named by its step alone.
      for (const event of x.events.slice(before)) expect(event, decision).not.toHaveProperty('itemKey');
      expect(statusOf(x.events), decision).toBe('running');
    }
  });

  it('leaves a park that Step Functions delivered twice as two parks with nothing between them', async () => {
    const x = await parkedNotifyTeam();
    const before = x.events.length;
    await runTask(x.deps, park(x, 0), signal());
    // The retry of the park task, as after a function cut off once its events were out.
    await runTask(x.deps, park(x, 1), signal());
    await runTask(x.deps, answered(x, 'retry'), signal());
    expect(x.events.slice(before).map(shape)).toEqual([
      ['run.parked', 'notify-team', 'operator'],
      ['run.parked', 'notify-team', 'operator'],
      ['run.resumed', 'notify-team', undefined],
    ]);
    expect(x.operators.map((request) => request.taskToken)).toEqual(['operator-token-0', 'operator-token-1']);
    // Both parks name the same wait, so its one end leaves the run running.
    expect(statusOf(x.events)).toBe('running');
  });
});

describe('waits of two elements of a foreach at once', () => {
  it('names the element on each park and each end, so the run waits until the last of them is answered', async () => {
    const x = executorHarness({
      changeSpec: (spec) => {
        // A read over the containers whose denial goes to the operator: the elements of its Map run at once.
        spec.steps.push({
          id: 'recheck',
          kind: 'tool',
          tool: 'tms___getShipment',
          risk: 'read',
          foreach: '{{steps.validate.feeContainers}}',
          input: { reference: '{{steps.extract.shipmentRef}}' },
          onDeny: { action: 'escalate' },
        });
      },
    });
    expect(allStates(x.bundle.stateMachine).get('recheck')?.MaxConcurrency).toBe(5);
    const keys = await runToForeach(x, 'recheck');
    const where = (index: number): JsonObject => ({
      stepId: 'recheck',
      statePath: `steps/recheck/items/${index}`,
      item: { index, key: keys[index] ?? '' },
    });
    const before = x.events.length;
    for (const index of [0, 1]) {
      const park = { task: 'operator', ...where(index), reason: 'denied', taskToken: `token-${index}` };
      await runTask(x.deps, taskInput(x, park), signal());
    }
    expect(statusOf(x.events)).toBe('parked');
    const answer = (index: number) =>
      runTask(
        x.deps,
        waitEndTask(x, where(index), { by: 'operator', result: { decision: 'continue' } }),
        signal(),
      );
    await answer(1);
    // The first element still waits for the operator.
    expect(statusOf(x.events)).toBe('parked');
    await answer(0);
    expect(statusOf(x.events)).toBe('running');
    expect(
      x.events.slice(before).map((event) => [event.type, 'itemKey' in event ? event.itemKey : undefined]),
    ).toEqual([
      ['run.parked', keys[0]],
      ['run.parked', keys[1]],
      ['run.resumed', keys[1]],
      ['run.resumed', keys[0]],
    ]);
  });
});

describe('a failed record never steers the run', () => {
  it('fails as retryable when its events cannot be put, and the compiled state goes on to the same Choice', async () => {
    const x = executorHarness();
    const { key, approvalId } = await deniedFee(x);
    const task = waitEndTask(x, firstFee(key), {
      by: 'approval',
      result: { decision: 'approved', approvalId, decidedBy: CARLA },
    });
    const broken = {
      ...x.deps,
      events: {
        put: async () => {
          throw new Error('EventBridge unavailable');
        },
      },
    };
    const records = new Map(x.steps.steps);
    const error = await failure(runTask(broken, task, signal()));
    // Retryable, so the state's Retry delivers it again; and it wrote nothing the run reads.
    expect(error.name).toBe(STEP_ERRORS.retryable);
    expect(x.steps.steps).toEqual(records);
    const record = allStates(x.bundle.stateMachine).get('post-fees.item.approval.answered');
    expect(record?.Retry).toContainEqual(
      expect.objectContaining({ ErrorEquals: expect.arrayContaining([STEP_ERRORS.retryable]) }),
    );
    // Succeeded or failed for good, the record goes to the Choice, which reads only the wait's answer.
    expect(record?.Next).toBe('post-fees.item.approval.decision');
    expect(record?.Catch).toEqual([
      { ErrorEquals: ['States.ALL'], ResultPath: '$.waitEndError', Next: 'post-fees.item.approval.decision' },
    ]);
    expect(record?.ResultPath).toBeNull();

    // Delivered again once the bus answers, it records the decision once.
    const before = x.events.length;
    await runTask(x.deps, { ...task, attempt: 1 }, signal());
    expect(x.events.slice(before).map((event) => event.type)).toEqual(['approval.decided', 'run.resumed']);
  });

  it('fails as fatal, with no event, when the expired request cannot be rebuilt', async () => {
    const x = executorHarness();
    const { key } = await deniedFee(x);
    const before = x.events.length;
    // A tool step opens no gate: nothing to retry, and the compiled Catch goes on to the expiry failure.
    const error = await failure(
      runTask(x.deps, waitEndTask(x, firstFee(key), { by: 'expiry', origin: 'gate' }), signal()),
    );
    expect(error.name).toBe(STEP_ERRORS.fatal);
    expect(x.events).toHaveLength(before);
    const record = allStates(x.bundle.stateMachine).get('post-fees.item.approval.unanswered');
    expect(record?.Catch).toEqual([
      { ErrorEquals: ['States.ALL'], ResultPath: '$.waitEndError', Next: 'post-fees.item.approval.expired' },
    ]);
  });

  it('puts its events again when delivered twice; the projected run and step stay as they were', async () => {
    const x = executorHarness();
    const { key, approvalId } = await deniedFee(x);
    const task = waitEndTask(x, firstFee(key), {
      by: 'approval',
      result: { decision: 'approved', approvalId, decidedBy: CARLA },
    });
    await runTask(x.deps, task, signal());
    const once = foldRunEvents(RUN_ID, x.events);
    // Nothing deduplicates a re-delivered record (D-038): the events come again under new sequence numbers.
    await runTask(x.deps, { ...task, attempt: 1 }, signal());
    const types = x.events.map((event) => event.type);
    expect(types.filter((type) => type === 'approval.decided')).toHaveLength(2);
    expect(types.filter((type) => type === 'run.resumed')).toHaveLength(2);
    const twice = foldRunEvents(RUN_ID, x.events);
    expect(twice.run?.status).toBe(once.run?.status);
    expect(twice.steps).toEqual(once.steps);
  });
});
