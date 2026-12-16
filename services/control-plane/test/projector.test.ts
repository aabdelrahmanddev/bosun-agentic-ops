import { allRoutes, type RunEvent } from '@bosun/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ok } from './support/api.ts';
import { envelope, queueMessage } from './support/events.ts';
import { createHarness, type Harness } from './support/harness.ts';
import { completedRunEvents, liveInTest, machineArn, project, startRun } from './support/scenario.ts';

let h: Harness;
let live: { bundleHash: string; sample: Record<string, unknown> };

beforeAll(async () => {
  h = await createHarness();
  live = await liveInTest(h);
}, 120_000);

afterAll(async () => {
  await h.close();
});

/** What the API shows of a run once its events are projected. */
async function view(runId: string) {
  const run = allRoutes.getRun.response.parse(await ok(h, 'dev', 'getRun', { params: { runId } }));
  const decisions = allRoutes.listDecisions.response.parse(
    await ok(h, 'dev', 'listDecisions', { query: { environment: 'test', runId } }),
  );
  const events = allRoutes.listRunEvents.response.parse(
    await ok(h, 'dev', 'listRunEvents', { params: { runId } }),
  );
  return {
    status: run.run.status,
    cost: run.run.costMicroUsd,
    steps: run.steps.map((step) => ({ stepId: step.stepId, status: step.status })),
    decisions: decisions.decisions.map((decision) => `${decision.seq}:${decision.effect}`).sort(),
    seqs: events.events.map((event) => event.seq),
  };
}

/** A deterministic shuffle, so that a failure can be reproduced. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const copy = [...items];
  let state = seed;
  for (let index = copy.length - 1; index > 0; index -= 1) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    const other = state % (index + 1);
    const held = copy[index];
    const swap = copy[other];
    if (held === undefined || swap === undefined) continue;
    copy[index] = swap;
    copy[other] = held;
  }
  return copy;
}

describe('the run projector', () => {
  it('converges on the same state from in-order, duplicated and out-of-order delivery', async () => {
    const inOrder = await startRun(h, live.sample);
    await project(h, completedRunEvents(h, inOrder, live.bundleHash));
    const expected = await view(inOrder);
    expect(expected.status).toBe('completed');
    expect(expected.seqs).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);

    const messy = await startRun(h, live.sample);
    const events = completedRunEvents(h, messy, live.bundleHash);
    const delivered: RunEvent[] = shuffled([...events, ...events, ...events.slice(2, 5)], 7);
    await project(h, delivered);
    expect(await view(messy)).toEqual(expected);
  });

  it('keeps a run completed when an older event arrives after the end', async () => {
    const runId = await startRun(h, live.sample);
    const events = completedRunEvents(h, runId, live.bundleHash);
    await project(h, events.slice(5));
    await project(h, events.slice(0, 5));
    expect((await view(runId)).status).toBe('completed');
  });

  it('leaves a malformed message and an event from another account for redelivery and the DLQ', async () => {
    expect(
      await h.services.projector.handle({ id: 'm', body: 'not json', receiptHandle: 'r', receiveCount: 1 }),
    ).toBe(false);
    const runId = await startRun(h, live.sample);
    const [first] = completedRunEvents(h, runId, live.bundleHash);
    if (first === undefined) throw new Error('no event');
    const foreign = envelope(first, { account: '999999999999', resources: [machineArn()] });
    expect(await h.services.projector.handle(queueMessage(foreign))).toBe(false);
    const stored = await h.db.pg.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM run_events WHERE run_id = $1',
      [runId],
    );
    expect(stored.rows[0]?.count).toBe(0);
  });

  it('refuses an event whose tenant does not own the run', async () => {
    const runId = await startRun(h, live.sample);
    const [first] = completedRunEvents(h, runId, live.bundleHash);
    if (first === undefined) throw new Error('no event');
    const claimed = { ...first, tenantId: 'northwind' };
    expect(
      await h.services.projector.handle(
        queueMessage(envelope(z.custom<RunEvent>().parse(claimed), { resources: [machineArn()] })),
      ),
    ).toBe(false);
  });

  it('refuses run events of a state machine that is not the run’s', async () => {
    const runId = await startRun(h, live.sample);
    const [first] = completedRunEvents(h, runId, live.bundleHash);
    if (first === undefined) throw new Error('no event');
    const other =
      'arn:aws:states:eu-central-1:222222222222:stateMachine:bosun-dev-northwind-test-manifest-discrepancy';
    expect(await h.services.projector.handle(queueMessage(envelope(first, { resources: [other] })))).toBe(
      false,
    );
  });
});
