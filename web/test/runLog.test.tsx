import type { RunEvent } from '@bosun/contracts';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { createApiClient, type RunEventsBatch } from '../src/api/client.ts';
import { followRunEvents, mergeEvents } from '../src/api/runEvents.ts';
import type { Transport } from '../src/api/transport.ts';
import { fallbackName } from '../src/app/people.ts';
import { announcement, buildLog, type LogItem, type LogSources } from '../src/screens/run/logModel.ts';
import { RunLog } from '../src/screens/run/RunLog.tsx';
import { fixtureWorkspace, startParkedRun } from './fixtureClock.ts';

/** The scripted run up to its approval, with the records the log joins to it. */
async function parkedRun() {
  const workspace = fixtureWorkspace();
  const { runId, approval } = await startParkedRun(workspace);
  const load = async (): Promise<{ events: RunEvent[]; sources: LogSources }> => {
    const [{ events }, { decisions }, { policies }, { variants }] = await Promise.all([
      workspace.api.call('listRunEvents', { params: { runId }, query: {} }),
      workspace.api.call('listDecisions', { query: { environment: 'test', runId } }),
      workspace.api.call('listPolicies'),
      workspace.api.call('listPolicyVariants'),
    ]);
    return { events, sources: { decisions, policies, variants, personName: fallbackName } };
  };
  return { workspace, runId, approval, load, ...(await load()) };
}

const renderLog = (items: readonly LogItem[]) =>
  render(
    <MemoryRouter>
      <RunLog items={items} onShowPolicy={() => undefined} />
    </MemoryRouter>,
  );

describe('mergeEvents', () => {
  it('keeps one entry per sequence number, in sequence order', async () => {
    const { events } = await parkedRun();
    const [first, second, third, fourth] = events;
    if (first === undefined || second === undefined || third === undefined || fourth === undefined) {
      throw new Error('The scripted run is too short for this test.');
    }
    // A poll that overlaps what a stream already delivered, out of order.
    const merged = mergeEvents([first, third], [fourth, third, second, second]);
    expect(merged.map((event) => event.seq)).toEqual([0, 1, 2, 3]);
  });

  it('returns the same list when nothing is new, so the screen does not redraw', async () => {
    const { events } = await parkedRun();
    expect(mergeEvents(events, events.slice(0, 5))).toBe(events);
  });
});

describe('buildLog', () => {
  it('has one item per event, in sequence order, whatever order they arrived in', async () => {
    const { events, sources } = await parkedRun();
    const items = buildLog([...events].reverse(), sources);
    expect(items.map((item) => item.seq)).toEqual(events.map((event) => event.seq));
  });

  it('joins each tool call to the policy that decided it', async () => {
    const { events, sources } = await parkedRun();
    const fees = buildLog(events, sources).filter(
      (item) => item.type === 'decision' && item.tool === 'tms___postCharge',
    );
    expect(fees.map((item) => item.type === 'decision' && item.effect)).toEqual([
      'allowed',
      'allowed',
      'blocked',
    ]);
    const blocked = fees[2];
    if (blocked?.type !== 'decision') {
      throw new Error('The third fee is not a decision.');
    }
    expect(blocked.rule).toBe(
      'Fees in one run may total up to €500 without approval. Beyond that, a person with the approver role decides.',
    );
    expect(blocked.reason).toContain('€540.00');
    expect(blocked.policy?.kind).toBe('variant');
    expect(blocked.outcome).toBe('The system was not called.');
  });

  it('shows a decision before its record has arrived, without a rule', async () => {
    const { events, sources } = await parkedRun();
    const items = buildLog(events, { ...sources, decisions: [] });
    const decision = items.find((item) => item.type === 'decision');
    expect(decision?.type === 'decision' && decision.rule).toBeUndefined();
  });

  it('names the rule of a denial from the event itself while its record has not arrived', async () => {
    const { events, sources } = await parkedRun();
    const blocked = buildLog(events, { ...sources, decisions: [] }).find(
      (item) => item.type === 'decision' && item.effect === 'blocked',
    );
    if (blocked?.type !== 'decision') {
      throw new Error('The scripted run has no denial.');
    }
    // The event names the pack variant; its policy record gives the plain sentence.
    expect(blocked.rule).toBe(
      'Fees in one run may total up to €500 without approval. Beyond that, a person with the approver role decides.',
    );
    expect(blocked.policy?.kind).toBe('variant');
    expect(blocked.reason).toBe(
      'Fees in this run would total €540.00; the limit without approval is €500.00.',
    );
  });

  it('says what an interceptor check refused when it determined a denial', async () => {
    const { events, sources } = await parkedRun();
    const relabelled = events.map((event) =>
      event.type === 'tool.called' && event.decision === 'denied'
        ? { ...event, determiningPolicies: ['interceptor:approval.missing'] }
        : event,
    );
    const blocked = buildLog(relabelled, { ...sources, decisions: [] }).find(
      (item) => item.type === 'decision' && item.effect === 'blocked',
    );
    expect(blocked?.type === 'decision' && blocked.rule).toBe('This call needs a person’s approval first.');
    expect(blocked?.type === 'decision' && blocked.policy).toBeUndefined();
  });

  it('pairs each record with its own call by sequence number, whatever order the records come in', async () => {
    const { events, sources } = await parkedRun();
    const fees = events.filter(
      (event) =>
        event.type === 'tool.called' && event.tool === 'tms___postCharge' && event.decision === 'allowed',
    );
    const [firstFee, secondFee] = fees;
    if (firstFee === undefined || secondFee === undefined) {
      throw new Error('The scripted run has fewer than two allowed fees.');
    }
    // Same time, reversed order, and a reason each: only the sequence number tells them apart.
    const records = sources.decisions
      .map((record) =>
        record.seq === firstFee.seq
          ? { ...record, reason: 'first fee', decidedAt: firstFee.time }
          : record.seq === secondFee.seq
            ? { ...record, reason: 'second fee', decidedAt: firstFee.time }
            : record,
      )
      .reverse();
    const items = buildLog(events, { ...sources, decisions: records });
    const reasonAt = (seq: number) => {
      const item = items.find((candidate) => candidate.seq === seq);
      return item?.type === 'decision' ? item.reason : undefined;
    };
    expect(reasonAt(firstFee.seq)).toBe('first fee');
    expect(reasonAt(secondFee.seq)).toBe('second fee');
  });

  it('marks the approval as waiting until a later event decides it', async () => {
    const { workspace, approval, load, events, sources } = await parkedRun();
    const waiting = buildLog(events, sources).find((item) => item.type === 'approval');
    expect(waiting?.type === 'approval' && waiting.state).toBe('waiting');

    await workspace.api.call('decideApproval', {
      params: { approvalId: approval.approvalId },
      body: { verdict: 'approve', reason: 'Three containers, three fees.' },
    });
    workspace.advance(60 * workspace.tickMs);
    const after = await load();
    const items = buildLog(after.events, after.sources);
    const decided = items.find((item) => item.type === 'approval');
    expect(decided?.type === 'approval' && decided.state).toBe('approved');

    // The lost response: not known, then looked up, then the recorded result, never a second write.
    const weights = items.filter((item) => item.type === 'decision' && item.tool === 'tms___correctWeight');
    expect(weights[0]?.type === 'decision' && weights[0].uncertain).toBe(true);
    expect(weights[1]?.type === 'decision' && weights[1].outcome).toContain(
      'the system was not called again',
    );
    expect(items[items.length - 1]).toMatchObject({ type: 'line', tone: 'done', title: 'Run completed' });
  });
});

describe('RunLog', () => {
  it('draws the entries in order, with a card that says Blocked in words', async () => {
    const { events, sources } = await parkedRun();
    renderLog(buildLog(events, sources));
    const log = screen.getByRole('list', { name: 'Run log' });
    const entries = within(log).getAllByRole('listitem');
    expect(entries).toHaveLength(events.length);
    expect(entries[0]?.textContent).toContain('Run started');
    expect(within(log).getAllByText('Blocked')).toHaveLength(1);
    expect(within(log).getByRole('link', { name: 'Review and decide' })).toBeTruthy();
  });

  it('announces a new decision once, in a polite live region', async () => {
    const { events, sources } = await parkedRun();
    const items = buildLog(events, sources);
    const blockedAt = items.findIndex((item) => item.type === 'decision' && item.effect === 'blocked');
    const view = renderLog(items.slice(0, blockedAt));
    const live = screen.getByRole('status');
    expect(live.getAttribute('aria-live')).toBe('polite');
    expect(live.textContent).toMatch(/^Allowed: /);

    view.rerender(
      <MemoryRouter>
        <RunLog items={items.slice(0, blockedAt + 1)} onShowPolicy={() => undefined} />
      </MemoryRouter>,
    );
    expect(live.textContent).toBe(
      'Blocked: Post charge. Fees in one run may total up to €500 without approval. Beyond that, a person with the approver role decides.',
    );

    // The same items again (a poll that brought nothing new) do not change what was said.
    view.rerender(
      <MemoryRouter>
        <RunLog items={[...items.slice(0, blockedAt + 1)]} onShowPolicy={() => undefined} />
      </MemoryRouter>,
    );
    expect(live.textContent).toMatch(/^Blocked: /);
  });

  it('says that a person is asked when the approval request arrives', async () => {
    const { events, sources } = await parkedRun();
    const approval = buildLog(events, sources).find((item) => item.type === 'approval');
    expect(approval === undefined ? undefined : announcement(approval)).toBe(
      'Waiting for approval by ops approver.',
    );
  });
});

describe('followRunEvents', () => {
  const RUN = 'run_01JF4ZK8Q2N7M3X5V9B6C0D1EH';
  const batch = (lastSeq: number, complete: boolean): RunEventsBatch => ({ events: [], lastSeq, complete });

  /** A server that answers polls from a list and records the sequence number each poll asked after. */
  function polledServer(answers: RunEventsBatch[]) {
    const askedAfter: (string | undefined)[] = [];
    const request: Transport['request'] = (asked) => {
      askedAfter.push(asked.query.after);
      const next = answers.shift();
      return next === undefined
        ? Promise.reject(new Error('asked too often'))
        : Promise.resolve({ status: 200, body: next });
    };
    return { askedAfter, request };
  }

  const follow = async (transport: Transport) => {
    const modes: string[] = [];
    const seen: number[] = [];
    await followRunEvents(
      createApiClient(transport),
      RUN,
      { onBatch: (received) => seen.push(received.lastSeq), onMode: (mode) => modes.push(mode) },
      { signal: new AbortController().signal, pollMs: 1 },
    );
    return { modes, seen };
  };

  it('polls from the last sequence number when the server offers no stream', async () => {
    const server = polledServer([batch(3, false), batch(7, false), batch(9, true)]);
    const { modes, seen } = await follow({ request: server.request });
    expect(modes).toEqual(['stream', 'poll']);
    expect(seen).toEqual([3, 7, 9]);
    expect(server.askedAfter).toEqual(['-1', '3', '7']);
  });

  it('takes over by polling when a stream ends before the run does', async () => {
    const server = polledServer([batch(8, true)]);
    const { modes, seen } = await follow({
      request: server.request,
      stream: (_request, onMessage) => {
        onMessage(batch(2, false));
        onMessage(batch(5, false));
        return Promise.resolve();
      },
    });
    expect(modes).toEqual(['stream', 'poll']);
    expect(seen).toEqual([2, 5, 8]);
    expect(server.askedAfter).toEqual(['5']);
  });

  it('does not poll when the stream delivered the end of the run', async () => {
    const server = polledServer([]);
    const { modes, seen } = await follow({
      request: server.request,
      stream: (_request, onMessage) => {
        onMessage(batch(9, true));
        return Promise.resolve();
      },
    });
    expect(modes).toEqual(['stream']);
    expect(seen).toEqual([9]);
    expect(server.askedAfter).toEqual([]);
  });
});
