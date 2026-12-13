import { createFixtureTransport } from '../preview/fixtureTransport.ts';
import { createApiClient } from '../src/api/client.ts';

/** The fixture workspace on a clock the test moves by hand. */
export function fixtureWorkspace(tickMs = 1000) {
  let time = Date.UTC(2026, 11, 13, 9, 0, 0);
  const transport = createFixtureTransport({ now: () => time, tickMs, latencyMs: 0 });
  return {
    transport,
    api: createApiClient(transport),
    tickMs,
    now: () => time,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

export type FixtureWorkspace = ReturnType<typeof fixtureWorkspace>;

/** Starts the scripted run and moves the clock until it waits for its approval. */
export async function startParkedRun(workspace: FixtureWorkspace) {
  const { run } = await workspace.api.call('startRun', {
    body: { environment: 'test', workflow: 'manifest-discrepancy', input: { shipmentRef: 'HF-SEA-10023' } },
  });
  workspace.advance(60 * workspace.tickMs);
  const { approvals } = await workspace.api.call('listApprovals', { query: { state: 'pending' } });
  const approval = approvals.find((candidate) => candidate.runId === run.runId);
  if (approval === undefined) {
    throw new Error('The scripted run did not ask for an approval.');
  }
  return { runId: run.runId, approval };
}
