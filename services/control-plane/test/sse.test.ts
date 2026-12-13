import { RunEventsResponseSchema } from '@bosun/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './support/harness.ts';
import { completedRunEvents, liveInTest, project, startRun } from './support/scenario.ts';

let h: Harness;
let live: { bundleHash: string; sample: Record<string, unknown> };

beforeAll(async () => {
  h = await createHarness();
  live = await liveInTest(h);
}, 120_000);

afterAll(async () => {
  await h.close();
});

async function stream(runId: string, after: number) {
  const token = await h.tokens.token('sub-dev');
  return h.app.inject({
    method: 'GET',
    url: `/api/runs/${runId}/events?after=${after}`,
    headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
  });
}

function batches(body: string) {
  return body
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => RunEventsResponseSchema.parse(JSON.parse(line.slice('data: '.length))));
}

describe('the run event stream', () => {
  it('sends the events after `after` in order, then ends once the run is complete', async () => {
    const runId = await startRun(h, live.sample);
    await project(h, completedRunEvents(h, runId, live.bundleHash));
    const response = await stream(runId, 3);
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    const sent = batches(response.body);
    expect(sent.flatMap((batch) => batch.events.map((event) => event.seq))).toEqual([4, 5, 6, 7, 8]);
    expect(sent.at(-1)?.complete).toBe(true);
  });

  it('follows a run while its events arrive, with heartbeats in between', async () => {
    const runId = await startRun(h, live.sample);
    const events = completedRunEvents(h, runId, live.bundleHash);
    await project(h, events.slice(0, 3));
    const pending = stream(runId, -1);
    await new Promise((resolve) => setTimeout(resolve, 80));
    await project(h, events.slice(3, 6));
    await new Promise((resolve) => setTimeout(resolve, 80));
    await project(h, events.slice(6));
    const response = await pending;
    const seqs = batches(response.body).flatMap((batch) => batch.events.map((event) => event.seq));
    expect(seqs).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(response.body).toContain(': ping');
  });

  it('answers an unknown run with a 404 body, not a stream', async () => {
    const response = await stream('run_01J0000000000000000000000Z', 0);
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toContain('application/json');
  });
});
