import {
  type RunEvent,
  RunEventSchema,
  type RunId,
  Sha256HexSchema,
  type StepRecord,
} from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import {
  buildRunTrace,
  createRunEventBuilder,
  foldRunEvents,
  orderRunEvents,
  type RunEventBody,
  type SequenceSource,
} from '../src/index.ts';
import { FakeClock, seededRandom } from './support/fakes.ts';
import { ANNA, OTHER_RUN_ID, RUN_ID, TENANT } from './support/fixtures.ts';

/** The atomic counter of the step store: one sequence per run, each call a larger number. */
class MemorySequence implements SequenceSource {
  private readonly counters = new Map<string, number>();

  next(runId: RunId): Promise<number> {
    const value = (this.counters.get(runId) ?? 0) + 1;
    this.counters.set(runId, value);
    return Promise.resolve(value);
  }
}

const HASH = Sha256HexSchema.parse('a'.repeat(64));
const APPROVAL = 'apr_01JF4ZKF0W2T4Y6A8C0E3G5J7M';

/** The story of one run of the manifest-discrepancy workflow, as bodies in the order they happened. */
const STORY: RunEventBody[] = [
  {
    type: 'run.started',
    workflow: 'manifest-discrepancy@1',
    bundleHash: HASH,
    initiator: 'trigger-manifest',
    persona: 'svc-ocean-import',
    triggerRef: 'hanse/test/payloads/t1.json',
  },
  { type: 'step.started', stepId: 'extract', kind: 'agent', attempt: 1 },
  {
    type: 'model.called',
    stepId: 'extract',
    modelId: 'model-small',
    modelRole: 'extract',
    fallback: false,
    inputTokens: 3000,
    outputTokens: 400,
    latencyMs: 900,
    costMicroUsd: 5000,
  },
  {
    type: 'step.failed',
    stepId: 'extract',
    attempt: 1,
    error: { code: 'upstream_timeout', message: 'The model call did not finish.' },
  },
  {
    type: 'step.retried',
    stepId: 'extract',
    attempt: 2,
    cause: { code: 'upstream_timeout', message: 'The model call did not finish.' },
  },
  {
    type: 'model.called',
    stepId: 'extract',
    modelId: 'model-small',
    modelRole: 'extract',
    fallback: false,
    inputTokens: 3000,
    outputTokens: 420,
    latencyMs: 800,
    costMicroUsd: 5100,
  },
  {
    type: 'step.completed',
    stepId: 'extract',
    attempt: 2,
    outputRef: 'hanse/test/runs/r1/extract.json',
    outputHash: HASH,
  },
  { type: 'step.started', stepId: 'validate', kind: 'rule', attempt: 1 },
  { type: 'step.completed', stepId: 'validate', attempt: 1, port: 'discrepancy' },
  { type: 'step.started', stepId: 'post-fees', itemKey: 'MSKU1234565', kind: 'tool', attempt: 1 },
  {
    type: 'tool.called',
    stepId: 'post-fees',
    itemKey: 'MSKU1234565',
    tool: 'tms___postCharge',
    lane: 'step',
    decision: 'allowed',
    outcome: 'succeeded',
    idempotencyKey: `step:post-fees:${'1'.repeat(64)}`,
    ledgerState: 'COMMITTED',
    latencyMs: 60,
  },
  { type: 'step.completed', stepId: 'post-fees', itemKey: 'MSKU1234565', attempt: 1, port: 'done' },
  { type: 'step.started', stepId: 'post-fees', itemKey: 'CSQU3054383', kind: 'tool', attempt: 1 },
  {
    type: 'tool.called',
    stepId: 'post-fees',
    itemKey: 'CSQU3054383',
    tool: 'tms___postCharge',
    lane: 'step',
    decision: 'denied',
    outcome: 'not_called',
    latencyMs: 12,
  },
  {
    type: 'approval.requested',
    stepId: 'post-fees',
    itemKey: 'CSQU3054383',
    approvalId: APPROVAL,
    actionHash: HASH,
    requiredRole: 'ops-manager',
    expiresAt: '2026-12-13T14:15:00.000Z',
  },
  { type: 'run.parked', reason: 'approval', stepId: 'post-fees' },
  {
    type: 'approval.decided',
    stepId: 'post-fees',
    itemKey: 'CSQU3054383',
    approvalId: APPROVAL,
    verdict: 'approve',
    decidedBy: ANNA,
  },
  { type: 'run.resumed', stepId: 'post-fees' },
  {
    type: 'tool.called',
    stepId: 'post-fees',
    itemKey: 'CSQU3054383',
    tool: 'tms___postCharge',
    lane: 'approved',
    decision: 'allowed',
    outcome: 'succeeded',
    idempotencyKey: `step:post-fees:${'2'.repeat(64)}`,
    ledgerState: 'COMMITTED',
    latencyMs: 70,
  },
  { type: 'step.completed', stepId: 'post-fees', itemKey: 'CSQU3054383', attempt: 1, port: 'done' },
  { type: 'step.started', stepId: 'notify-customer', kind: 'tool', attempt: 1 },
  { type: 'step.completed', stepId: 'notify-customer', attempt: 1 },
  { type: 'run.completed', costMicroUsd: 10_160 },
];

async function build(story: readonly RunEventBody[], runId: RunId = RUN_ID): Promise<RunEvent[]> {
  const clock = new FakeClock();
  const builder = createRunEventBuilder(
    { tenantId: TENANT, environment: 'test', runId, traceId: 'trace-1' },
    clock,
    new MemorySequence(),
  );
  const events: RunEvent[] = [];
  for (const body of story) {
    events.push(await builder.build(body));
    clock.advanceSeconds(2);
  }
  return events;
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const random = seededRandom(seed);
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    const held = copy[index];
    const swapped = copy[other];
    if (held !== undefined && swapped !== undefined) {
      copy[index] = swapped;
      copy[other] = held;
    }
  }
  return copy;
}

describe('createRunEventBuilder', () => {
  it('stamps tenant, run, trace, time from the clock and a sequence number that grows', async () => {
    const events = await build(STORY);
    expect(events.map((event) => event.seq)).toEqual(STORY.map((_body, index) => index + 1));
    expect(events[0]).toMatchObject({
      tenantId: TENANT,
      environment: 'test',
      runId: RUN_ID,
      traceId: 'trace-1',
      time: '2026-12-13T10:15:00.000Z',
    });
    expect(events[1]?.time).toBe('2026-12-13T10:15:02.000Z');
    for (const event of events) expect(RunEventSchema.safeParse(event).success).toBe(true);
  });

  it('keeps the sequence growing when two builders of one run share the counter', async () => {
    const sequence = new MemorySequence();
    const context = { tenantId: TENANT, environment: 'test', runId: RUN_ID, traceId: 'trace-1' } as const;
    const executor = createRunEventBuilder(context, new FakeClock(), sequence);
    const interceptor = createRunEventBuilder(context, new FakeClock(), sequence);
    const body: RunEventBody = { type: 'step.started', stepId: 'extract', kind: 'agent', attempt: 1 };
    const seqs = [
      (await executor.build(body)).seq,
      (await interceptor.build(body)).seq,
      (await executor.build(body)).seq,
    ];
    expect(seqs).toEqual([1, 2, 3]);
  });

  it('refuses a body that is not a valid event, and cannot be made to change the envelope', async () => {
    const builder = createRunEventBuilder(
      { tenantId: TENANT, environment: 'test', runId: RUN_ID, traceId: 'trace-1' },
      new FakeClock(),
      new MemorySequence(),
    );
    await expect(
      builder.build({ type: 'step.started', stepId: 'extract', kind: 'agent', attempt: 0 }),
    ).rejects.toThrowError();
    const smuggled: RunEventBody = Object.assign(
      { type: 'run.resumed' as const },
      { tenantId: 'northwind', runId: OTHER_RUN_ID, seq: 999 },
    );
    expect(await builder.build(smuggled)).toMatchObject({ tenantId: TENANT, runId: RUN_ID, seq: 2 });
  });
});

describe('foldRunEvents', () => {
  it('projects the run summary', async () => {
    const events = await build(STORY);
    expect(foldRunEvents(RUN_ID, events).run).toEqual({
      runId: RUN_ID,
      tenantId: TENANT,
      environment: 'test',
      workflow: 'manifest-discrepancy@1',
      status: 'completed',
      initiator: 'trigger-manifest',
      triggerRef: 'hanse/test/payloads/t1.json',
      startedAt: '2026-12-13T10:15:00.000Z',
      endedAt: '2026-12-13T10:15:44.000Z',
      costMicroUsd: 10_160,
      lastSeq: 23,
    });
  });

  it('projects one record per step and per foreach element, in order of first appearance', async () => {
    const { steps } = foldRunEvents(RUN_ID, await build(STORY));
    expect(
      steps.map(({ stepId, itemKey, kind, attempt, status, port, costMicroUsd }) => ({
        stepId,
        itemKey,
        kind,
        attempt,
        status,
        port,
        costMicroUsd,
      })),
    ).toEqual([
      {
        stepId: 'extract',
        itemKey: undefined,
        kind: 'agent',
        attempt: 2,
        status: 'completed',
        port: undefined,
        costMicroUsd: 10_100,
      },
      {
        stepId: 'validate',
        itemKey: undefined,
        kind: 'rule',
        attempt: 1,
        status: 'completed',
        port: 'discrepancy',
        costMicroUsd: 0,
      },
      {
        stepId: 'post-fees',
        itemKey: 'MSKU1234565',
        kind: 'tool',
        attempt: 1,
        status: 'completed',
        port: 'done',
        costMicroUsd: 0,
      },
      {
        stepId: 'post-fees',
        itemKey: 'CSQU3054383',
        kind: 'tool',
        attempt: 1,
        status: 'completed',
        port: 'done',
        costMicroUsd: 0,
      },
      {
        stepId: 'notify-customer',
        itemKey: undefined,
        kind: 'tool',
        attempt: 1,
        status: 'completed',
        port: undefined,
        costMicroUsd: 0,
      },
    ]);
    expect(steps[0]).toMatchObject({
      startedAt: '2026-12-13T10:15:02.000Z',
      endedAt: '2026-12-13T10:15:12.000Z',
      outputRef: 'hanse/test/runs/r1/extract.json',
    });
  });

  it('shows each state on the way: running, failed attempt, denied, waiting, parked, resumed', async () => {
    const events = await build(STORY);
    const upTo = (count: number) => foldRunEvents(RUN_ID, events.slice(0, count));
    const step = (count: number, stepId: string, itemKey?: string) =>
      upTo(count).steps.find((record) => record.stepId === stepId && record.itemKey === itemKey);
    expect(upTo(0)).toEqual({ run: undefined, steps: [] });
    expect(upTo(1).run).toMatchObject({ status: 'running', costMicroUsd: 0, lastSeq: 1 });
    expect(upTo(1).run?.endedAt).toBeUndefined();
    expect(step(3, 'extract')).toMatchObject({ status: 'running', attempt: 1, costMicroUsd: 5000 });
    expect(upTo(3).run).toMatchObject({ costMicroUsd: 5000 });
    expect(step(4, 'extract')).toMatchObject({ status: 'failed', attempt: 1 });
    expect(step(5, 'extract')).toMatchObject({ status: 'running', attempt: 2 });
    expect(step(14, 'post-fees', 'CSQU3054383')).toMatchObject({ status: 'denied' });
    expect(step(15, 'post-fees', 'CSQU3054383')).toMatchObject({ status: 'waiting' });
    expect(step(15, 'post-fees', 'MSKU1234565')).toMatchObject({ status: 'completed' });
    expect(upTo(16).run).toMatchObject({ status: 'parked' });
    expect(step(17, 'post-fees', 'CSQU3054383')).toMatchObject({ status: 'running' });
    expect(upTo(18).run).toMatchObject({ status: 'running' });
  });

  it('gives the same projection for any order of delivery', async () => {
    const events = await build(STORY);
    const expected = foldRunEvents(RUN_ID, events);
    for (let seed = 1; seed <= 200; seed += 1) {
      expect(foldRunEvents(RUN_ID, shuffled(events, seed)), `seed ${seed}`).toEqual(expected);
    }
    expect(foldRunEvents(RUN_ID, [...events].reverse())).toEqual(expected);
  });

  it('gives the same projection when events are delivered more than once', async () => {
    const events = await build(STORY);
    const expected = foldRunEvents(RUN_ID, events);
    expect(foldRunEvents(RUN_ID, [...events, ...events])).toEqual(expected);
    for (let seed = 1; seed <= 100; seed += 1) {
      const random = seededRandom(seed);
      const duplicated = events.flatMap((event) =>
        Array.from({ length: 1 + Math.floor(random() * 3) }, () => event),
      );
      expect(foldRunEvents(RUN_ID, shuffled(duplicated, seed)), `seed ${seed}`).toEqual(expected);
    }
  });

  it('is the same whether a batch is folded at once or the prefix is folded again as events arrive', async () => {
    const events = await build(STORY);
    for (let seed = 1; seed <= 50; seed += 1) {
      const arrival = shuffled(events, seed);
      const received: RunEvent[] = [];
      for (const event of arrival) {
        received.push(event);
        // What the projector shows after each arrival equals the fold of the same set in sequence order.
        const inOrder = [...received].sort((left, right) => left.seq - right.seq);
        expect(foldRunEvents(RUN_ID, received)).toEqual(foldRunEvents(RUN_ID, inOrder));
      }
      expect(foldRunEvents(RUN_ID, received)).toEqual(foldRunEvents(RUN_ID, events));
    }
  });

  it('ignores events of another run', async () => {
    const events = await build(STORY);
    const other = await build(STORY.slice(0, 4), OTHER_RUN_ID);
    expect(foldRunEvents(RUN_ID, shuffled([...events, ...other], 5))).toEqual(foldRunEvents(RUN_ID, events));
    expect(foldRunEvents(OTHER_RUN_ID, [...events, ...other]).run).toMatchObject({
      runId: OTHER_RUN_ID,
      status: 'running',
      lastSeq: 4,
    });
  });

  it('shows nothing of a run or a step before its start event has arrived', async () => {
    const events = await build(STORY);
    const withoutStart = events.slice(1);
    expect(foldRunEvents(RUN_ID, withoutStart).run).toBeUndefined();
    const withoutStepStart = events.filter(
      (event) => !(event.type === 'step.started' && event.stepId === 'validate'),
    );
    expect(foldRunEvents(RUN_ID, withoutStepStart).steps.map((step) => step.stepId)).not.toContain(
      'validate',
    );
  });

  it('keeps a final status: a late event cannot reopen a finished run', async () => {
    const events = await build([
      ...STORY,
      { type: 'run.parked', reason: 'operator' },
      { type: 'run.resumed' },
    ]);
    expect(foldRunEvents(RUN_ID, events).run).toMatchObject({
      status: 'completed',
      endedAt: '2026-12-13T10:15:44.000Z',
      lastSeq: 25,
    });
  });

  it('projects a failed run with a rejected approval, an expiry and a compensation', async () => {
    const events = await build([
      ...STORY.slice(0, 12),
      { type: 'step.started', stepId: 'post-fees', itemKey: 'CSQU3054383', kind: 'tool', attempt: 1 },
      {
        type: 'approval.requested',
        stepId: 'post-fees',
        itemKey: 'CSQU3054383',
        approvalId: APPROVAL,
        actionHash: HASH,
        requiredRole: 'ops-manager',
        expiresAt: '2026-12-13T14:15:00.000Z',
      },
      {
        type: 'approval.expired',
        stepId: 'post-fees',
        itemKey: 'CSQU3054383',
        approvalId: APPROVAL,
        escalatedTo: 'finance-lead',
      },
      {
        type: 'approval.decided',
        stepId: 'post-fees',
        itemKey: 'CSQU3054383',
        approvalId: APPROVAL,
        verdict: 'reject',
        decidedBy: ANNA,
      },
      {
        type: 'compensation.started',
        stepId: 'post-fees',
        itemKey: 'MSKU1234565',
        tool: 'tms___voidCharge',
        idempotencyKey: `comp:step:post-fees:${'1'.repeat(64)}`,
      },
      {
        type: 'compensation.completed',
        stepId: 'post-fees',
        itemKey: 'MSKU1234565',
        tool: 'tms___voidCharge',
        outcome: 'succeeded',
      },
      {
        type: 'run.failed',
        error: { code: 'approval_invalid', message: 'The approval was rejected.' },
        stepId: 'post-fees',
        costMicroUsd: 10_100,
      },
    ]);
    const { run, steps } = foldRunEvents(RUN_ID, events);
    expect(run).toMatchObject({ status: 'failed', costMicroUsd: 10_100 });
    const byItem = (itemKey: string) => steps.find((step) => step.itemKey === itemKey);
    expect(byItem('CSQU3054383')).toMatchObject({ status: 'denied' });
    expect(byItem('CSQU3054383')?.endedAt).toBeDefined();
    expect(byItem('MSKU1234565')).toMatchObject({ status: 'compensated' });
    // While the request was only escalated the step was still waiting.
    expect(
      foldRunEvents(RUN_ID, events.slice(0, 15)).steps.find((step) => step.itemKey === 'CSQU3054383'),
    ).toMatchObject({ status: 'waiting' });
  });

  it('fails a step whose approval expired without anyone left to ask, and keeps a failed compensation visible', async () => {
    const events = await build([
      STORY[0] ?? { type: 'run.resumed' },
      { type: 'step.started', stepId: 'correct-weight', kind: 'tool', attempt: 1 },
      {
        type: 'approval.requested',
        stepId: 'correct-weight',
        approvalId: APPROVAL,
        actionHash: HASH,
        requiredRole: 'ops-manager',
        expiresAt: '2026-12-13T14:15:00.000Z',
      },
      { type: 'approval.expired', stepId: 'correct-weight', approvalId: APPROVAL },
      {
        type: 'compensation.completed',
        stepId: 'correct-weight',
        tool: 'tms___voidCharge',
        outcome: 'failed',
      },
      { type: 'run.cancelled', cancelledBy: ANNA, reason: 'not needed' },
    ]);
    const { run, steps } = foldRunEvents(RUN_ID, events);
    expect(steps[0]).toMatchObject({ status: 'failed' });
    expect(run).toMatchObject({ status: 'cancelled', costMicroUsd: 0 });
  });

  it('does not let a refused call inside an agent step decide the step', async () => {
    const events = await build([
      STORY[0] ?? { type: 'run.resumed' },
      { type: 'step.started', stepId: 'investigate', kind: 'agent', attempt: 1 },
      {
        type: 'tool.called',
        stepId: 'investigate',
        tool: 'tms___postCharge',
        lane: 'agent',
        decision: 'denied',
        outcome: 'not_called',
        latencyMs: 9,
      },
    ]);
    expect(foldRunEvents(RUN_ID, events).steps[0]).toMatchObject({ status: 'running' });
  });
});

/**
 * A task that Step Functions runs again can put its events again under new numbers (D-038), and an attempt it
 * stopped waiting for can still put its own later. Each body below is one of those copies, after the run went on.
 */
describe('foldRunEvents: copies of events from a task that ran again', () => {
  const ITEM = 'CSQU3054383';
  const decided: RunEventBody = {
    type: 'approval.decided',
    stepId: 'post-fees',
    itemKey: ITEM,
    approvalId: APPROVAL,
    verdict: 'approve',
    decidedBy: ANNA,
  };
  /** An element denied, approved, and completed on the approved lane, as the run folds it before any copy. */
  const approvedThenCompleted: RunEventBody[] = [
    ...STORY.slice(0, 13),
    ...STORY.slice(13, 18).map((body) =>
      body.type === 'run.parked' || body.type === 'run.resumed' ? { ...body, itemKey: ITEM } : body,
    ),
    { type: 'step.started', stepId: 'post-fees', itemKey: ITEM, kind: 'tool', attempt: 1 },
    ...STORY.slice(18, 20),
  ];
  const element = (steps: readonly StepRecord[]) =>
    steps.find((step) => step.stepId === 'post-fees' && step.itemKey === ITEM);

  it('keeps an element completed when a copy of its approval, its request or its denial arrives later', async () => {
    const before = element(foldRunEvents(RUN_ID, await build(approvedThenCompleted)).steps);
    expect(before).toMatchObject({ status: 'completed', port: 'done' });
    for (const copy of [STORY[13], STORY[14], decided]) {
      if (copy === undefined || copy.type === 'run.parked') throw new Error('the story changed');
      const { steps, run } = foldRunEvents(RUN_ID, await build([...approvedThenCompleted, copy]));
      expect(element(steps), copy.type).toEqual(before);
      expect(run?.status, copy.type).toBe('running');
    }
  });

  it('keeps a completed step completed when an attempt it stopped waiting for starts late or fails late', async () => {
    const started: RunEventBody = { type: 'step.started', stepId: 'validate', kind: 'rule', attempt: 1 };
    const failed: RunEventBody = {
      type: 'step.failed',
      stepId: 'validate',
      attempt: 1,
      error: { code: 'upstream_timeout', message: 'A dependency did not answer.' },
    };
    const completedBy = (attempt: number): RunEventBody => ({
      type: 'step.completed',
      stepId: 'validate',
      attempt,
      port: 'discrepancy',
    });
    const retrying: RunEventBody = {
      type: 'step.retried',
      stepId: 'validate',
      attempt: 2,
      cause: { code: 'upstream_timeout', message: 'A dependency did not answer.' },
    };
    const story: RunEventBody[] = [STORY[0] ?? started, started, { ...started, attempt: 2 }, completedBy(2)];
    const before = foldRunEvents(RUN_ID, await build(story)).steps[0];
    expect(before).toMatchObject({ status: 'completed', attempt: 2, port: 'discrepancy' });
    for (const late of [[failed], [started, failed], [completedBy(1)], [retrying]]) {
      expect(foldRunEvents(RUN_ID, await build([...story, ...late])).steps[0]).toEqual(before);
    }
    // The first completion is the step's record, even when the attempt that replaced it fails afterwards.
    const byFirst: RunEventBody[] = [
      STORY[0] ?? started,
      started,
      { ...started, attempt: 2 },
      completedBy(1),
    ];
    const recorded = foldRunEvents(RUN_ID, await build(byFirst)).steps[0];
    expect(recorded).toMatchObject({ status: 'completed', port: 'discrepancy' });
    const failedAfter = await build([...byFirst, { ...failed, attempt: 2 }]);
    expect(foldRunEvents(RUN_ID, failedAfter).steps[0]).toEqual(recorded);
    // A failed attempt is still followed by the next one.
    const retried = foldRunEvents(RUN_ID, await build([STORY[0] ?? started, started, failed, started]))
      .steps[0];
    expect(retried).toMatchObject({ status: 'running' });
    expect(retried?.endedAt).toBeUndefined();
    // The failure of an attempt that the next one replaced, put once that one started, ends nothing.
    const replaced = foldRunEvents(
      RUN_ID,
      await build([STORY[0] ?? started, started, { ...started, attempt: 2 }, failed]),
    ).steps[0];
    expect(replaced).toMatchObject({ status: 'running', attempt: 2 });
    expect(replaced?.endedAt).toBeUndefined();
  });

  it('lets the attempt that replaced a stopped one be denied and wait, whatever the stopped one puts late', async () => {
    const lateFailure: RunEventBody = {
      type: 'step.failed',
      stepId: 'post-fees',
      itemKey: ITEM,
      attempt: 1,
      error: { code: 'upstream_timeout', message: 'A dependency did not answer.' },
    };
    const denial = STORY[13];
    const request = STORY[14];
    if (denial?.type !== 'tool.called' || request?.type !== 'approval.requested') {
      throw new Error('the story changed');
    }
    const story = await build([
      ...STORY.slice(0, 13),
      { type: 'step.started', stepId: 'post-fees', itemKey: ITEM, kind: 'tool', attempt: 2 },
      lateFailure,
      denial,
    ]);
    expect(element(foldRunEvents(RUN_ID, story).steps)).toMatchObject({ status: 'denied', attempt: 2 });
    const waiting = await build([
      ...STORY.slice(0, 13),
      { type: 'step.started', stepId: 'post-fees', itemKey: ITEM, kind: 'tool', attempt: 2 },
      lateFailure,
      denial,
      request,
    ]);
    const record = element(foldRunEvents(RUN_ID, waiting).steps);
    expect(record).toMatchObject({ status: 'waiting', attempt: 2 });
    expect(record?.endedAt).toBeUndefined();
  });

  it('keeps a rejected or expired approval ended when a copy of its request or decision arrives', async () => {
    const story = await build([
      ...STORY.slice(0, 15),
      { ...decided, verdict: 'reject' },
      STORY[14] ?? decided,
      decided,
    ]);
    expect(element(foldRunEvents(RUN_ID, story).steps)).toMatchObject({ status: 'denied' });
    const expiry: RunEventBody = {
      type: 'approval.expired',
      stepId: 'post-fees',
      itemKey: ITEM,
      approvalId: APPROVAL,
    };
    const expired = await build([...STORY.slice(0, 15), expiry, decided, STORY[14] ?? decided]);
    expect(element(foldRunEvents(RUN_ID, expired).steps)).toMatchObject({ status: 'failed' });
    // A copy of the expiry itself does not move the end of the attempt either.
    const once = element(foldRunEvents(RUN_ID, await build([...STORY.slice(0, 15), expiry])).steps);
    const twice = element(foldRunEvents(RUN_ID, await build([...STORY.slice(0, 15), expiry, expiry])).steps);
    expect(twice).toEqual(once);
  });
});

describe('foldRunEvents: waits of the elements of a foreach', () => {
  const park = (itemKey: string): RunEventBody => ({
    type: 'run.parked',
    reason: 'operator',
    stepId: 'recheck',
    itemKey,
  });
  const resume = (itemKey: string): RunEventBody => ({ type: 'run.resumed', stepId: 'recheck', itemKey });
  const statusAfter = async (bodies: readonly RunEventBody[]) =>
    foldRunEvents(RUN_ID, await build([STORY[0] ?? resume('a'), ...bodies])).run?.status;

  it('stays parked while any element still waits, and runs once every wait has ended', async () => {
    expect(await statusAfter([park('MSKU1234565'), park('TGHU7654320')])).toBe('parked');
    expect(await statusAfter([park('MSKU1234565'), park('TGHU7654320'), resume('MSKU1234565')])).toBe(
      'parked',
    );
    expect(
      await statusAfter([
        park('MSKU1234565'),
        park('TGHU7654320'),
        resume('MSKU1234565'),
        resume('TGHU7654320'),
      ]),
    ).toBe('running');
    // In any order of the ends.
    expect(
      await statusAfter([
        park('MSKU1234565'),
        park('TGHU7654320'),
        resume('TGHU7654320'),
        resume('MSKU1234565'),
      ]),
    ).toBe('running');
  });

  it('counts a wait parked twice once, and lets an end close only the wait of its own step and element', async () => {
    expect(await statusAfter([park('MSKU1234565'), park('MSKU1234565'), resume('MSKU1234565')])).toBe(
      'running',
    );
    expect(await statusAfter([park('MSKU1234565'), resume('TGHU7654320')])).toBe('parked');
    expect(
      await statusAfter([
        park('MSKU1234565'),
        { type: 'run.resumed', stepId: 'other', itemKey: 'MSKU1234565' },
      ]),
    ).toBe('parked');
    // A wait outside a foreach is named by its step alone.
    expect(
      await statusAfter([
        { type: 'run.parked', reason: 'approval', stepId: 'release-gate' },
        park('MSKU1234565'),
        { type: 'run.resumed', stepId: 'release-gate' },
      ]),
    ).toBe('parked');
  });
});

describe('orderRunEvents', () => {
  it('keeps one event per sequence number, chosen the same way whichever arrived first', async () => {
    const [first, second] = await build(STORY.slice(0, 2));
    if (first === undefined || second === undefined) throw new Error('two events expected');
    const impostor = RunEventSchema.parse({ ...second, seq: first.seq });
    const one = orderRunEvents(RUN_ID, [first, impostor, second]);
    const other = orderRunEvents(RUN_ID, [second, impostor, first]);
    expect(one).toEqual(other);
    expect(one.map((event) => event.seq)).toEqual([1, 2]);
  });
});

describe('buildRunTrace', () => {
  it('groups the events under their step and keeps the run-level ones apart', async () => {
    const events = await build(STORY);
    const trace = buildRunTrace(RUN_ID, shuffled(events, 11));
    expect(trace?.run.status).toBe('completed');
    expect(trace?.runEvents.map((event) => event.type)).toEqual([
      'run.started',
      'run.parked',
      'run.resumed',
      'run.completed',
    ]);
    expect(trace?.steps.map((entry) => [entry.step.stepId, entry.step.itemKey, entry.events.length])).toEqual(
      [
        ['extract', undefined, 6],
        ['validate', undefined, 2],
        ['post-fees', 'MSKU1234565', 3],
        ['post-fees', 'CSQU3054383', 6],
        ['notify-customer', undefined, 2],
      ],
    );
    const total =
      (trace?.runEvents.length ?? 0) +
      (trace?.steps.reduce((sum, entry) => sum + entry.events.length, 0) ?? 0);
    expect(total).toBe(events.length);
  });

  it('is undefined until the run has started', async () => {
    const events = await build(STORY);
    expect(buildRunTrace(RUN_ID, events.slice(1))).toBeUndefined();
  });
});
