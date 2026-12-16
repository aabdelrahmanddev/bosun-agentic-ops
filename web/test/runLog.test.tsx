import { DEFAULT_PORT, type RunEvent, RunEventSchema } from '@bosun/contracts';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { createApiClient, type RunEventsBatch } from '../src/api/client.ts';
import { followRunEvents, mergeEvents } from '../src/api/runEvents.ts';
import type { Transport } from '../src/api/transport.ts';
import { fallbackName } from '../src/app/people.ts';
import {
  announcement,
  buildLog,
  type LogItem,
  type LogSources,
  openWaits,
  waitingFor,
} from '../src/screens/run/logModel.ts';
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

const NO_SOURCES: LogSources = { decisions: [], policies: [], variants: [], personName: fallbackName };

/** Event bodies with the envelope the executor's event builder adds, numbered in the order given. */
function numbered(bodies: readonly Record<string, unknown>[]): RunEvent[] {
  return RunEventSchema.array().parse(
    bodies.map((body, index) => ({
      tenantId: 'hanse',
      environment: 'test',
      runId: 'run_01JF5000000000000000000301',
      traceId: 'trace-1',
      seq: index + 1,
      time: new Date(Date.UTC(2026, 11, 14, 9, 0, index)).toISOString(),
      ...body,
    })),
  );
}

/** How a step attempt ends while the outcome of its write is open, and when the last attempt gives up on it. */
const RECONCILE_REQUIRED = {
  code: 'reconcile_required',
  message: 'reconcile_required: The outcome of the write is not established yet.',
};
const OUTCOME_UNKNOWN = {
  code: 'tool_outcome_unknown',
  message: 'tool_outcome_unknown: the outcome of a write could not be established',
};

/**
 * The events of the executor for a weight correction whose response was lost and whose lookup fails, attempt by
 * attempt until the last one gives up, as its harness prints them (`runToolStep`, dispatch's `step.failed`).
 * Item keys are the executor's (`itemKeyOf`).
 */
function unsettledWeight(itemKey: string, key: string, options: { looksUpFirst?: boolean } = {}) {
  const at = { stepId: 'correct-weight', itemKey };
  const call = { ...at, type: 'tool.called', lane: 'step', decision: 'allowed' };
  const attempt = (n: number) => [
    { ...at, type: 'step.started', kind: 'tool', attempt: n },
    { ...call, tool: 'tms___correctWeight', outcome: 'unknown', idempotencyKey: key, latencyMs: 30 },
    // The first attempt sent the write itself; a later one meets the open entry and looks the change up.
    ...(n === 1 && options.looksUpFirst !== true
      ? []
      : [{ ...call, tool: 'tms___findChange', outcome: 'failed', latencyMs: 10_000 }]),
    { ...at, type: 'step.failed', attempt: n, error: n === 4 ? OUTCOME_UNKNOWN : RECONCILE_REQUIRED },
  ];
  return [1, 2, 3, 4].flatMap(attempt);
}

const ITEM_1 = '0-050e481998748421';
const ITEM_2 = '1-425e0f9e8e8f6b6e';
const KEY_1 = 'biz:7897a4d5b6e1c0f2a9d8e7c6';
const KEY_2 = 'biz:d4661931d1a2b3c4d5e6f708';
/** A park and a resume as the executor emitted them before they named the element of a `foreach`. */
const OPERATOR_PARK = { type: 'run.parked', reason: 'operator', stepId: 'correct-weight' };
const RESUMED = { type: 'run.resumed', stepId: 'correct-weight' };

/** The title and detail of each line that says the run waits for an operator. */
const operatorLines = (events: readonly RunEvent[]) =>
  buildLog(events, NO_SOURCES).flatMap((item) =>
    item.type === 'line' && item.title.startsWith('The run is waiting for an operator')
      ? [[item.title, item.detail]]
      : [],
  );

const PARKED = ['The run is waiting for an operator.', 'At step correct-weight'];
const ASKED_AGAIN = [
  'The run is waiting for an operator: asked again',
  'A later attempt of step correct-weight parked the run again. Its request replaces the earlier one.',
];

/** The executor's readings of a write the policy engine refused without a denial (`engineRefusal`). */
const SESSION_READING = 'The gateway refused the policy session, so this attempt was not sent.';
const RESEND_READING =
  'The gateway denied this resend. An earlier attempt may have landed, so the outcome of the write stays open.';

/** What the log says of a write refused with the policy session when nothing of it may have landed before. */
const NOT_SENT_SAME_KEY =
  'This attempt was not sent. Any later attempt carries the same key, so the write is made at most once.';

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
  it('keeps the outcome open on a denied resend of a write, and says a refused read was not sent', () => {
    const base = {
      tenantId: 'hanse',
      environment: 'test',
      runId: 'run_01JF5000000000000000000301',
      traceId: 'trace-1',
      type: 'tool.called',
      lane: 'step',
      decision: 'denied',
      latencyMs: 30,
      determiningPolicies: ['policy_engine'],
    } as const;
    const events = RunEventSchema.array().parse([
      {
        ...base,
        seq: 1,
        time: '2026-12-14T09:00:01.000Z',
        stepId: 'post-fees',
        itemKey: 'BXFU9066937',
        tool: 'tms___postCharge',
        outcome: 'unknown',
        idempotencyKey: 'biz:fee-BXFU9066937',
        reading:
          'The gateway denied this resend. An earlier attempt may have landed, so the outcome of the write stays open.',
      },
      {
        ...base,
        seq: 2,
        time: '2026-12-14T09:00:02.000Z',
        stepId: 'booking',
        tool: 'tms___getShipment',
        outcome: 'not_called',
        reading: 'The gateway refused the policy session, so this attempt was not sent.',
      },
    ]);
    const [resend, read] = buildLog(events, {
      decisions: [],
      policies: [],
      variants: [],
      personName: fallbackName,
    });
    expect(resend).toMatchObject({ type: 'decision', effect: 'blocked', uncertain: true, write: true });
    expect(resend?.type === 'decision' && resend.outcome).toMatch(/earlier one may have landed/);
    expect(resend?.type === 'decision' && resend.outcome).not.toMatch(/was not called\./);
    expect(read).toMatchObject({ type: 'decision', effect: 'blocked', uncertain: false, write: false });
    expect(read?.type === 'decision' && read.outcome).toBe(
      'Stopped at the gateway; the system was not called.',
    );
    // Neither call reached the system: each was requested, not made.
    expect([resend, read].map((item) => item?.type === 'decision' && item.caller)).toEqual([
      'Requested by a deterministic step',
      'Requested by a deterministic step',
    ]);
    expect(resend === undefined ? undefined : announcement(resend)).toMatch(
      /^Blocked: Post charge\. Outcome unknown\./,
    );
  });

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
      'Per run, without approval: fees may total up to €500. Beyond that, a person with the approver role decides.',
    );
    expect(blocked.reason).toContain('€540.00');
    expect(blocked.reason).toMatch(/The first two fees are posted; this third one was not\.$/);
    expect(blocked.policy?.kind).toBe('variant');
    // Generic words: the outcome names no system, so it reads true for every tool.
    expect(blocked.outcome).toBe('Stopped at the gateway; the system was not called.');
    expect(fees.map((item) => item.type === 'decision' && item.caller)).toEqual([
      'Called by a deterministic step',
      'Called by a deterministic step',
      'Requested by a deterministic step',
    ]);
  });

  it('says an earlier attempt may have landed only on a denied resend, or after a call that may have landed', () => {
    const at = { stepId: 'post-fees', itemKey: '0-aa703123f992a2b6' };
    const fee = {
      ...at,
      type: 'tool.called',
      tool: 'tms___postCharge',
      lane: 'step',
      idempotencyKey: 'biz:8a34c0ffee11d2e3f4a5b6c7',
      latencyMs: 40,
    };
    const refused = { decision: 'denied', determiningPolicies: ['policy_engine'], outcome: 'unknown' };
    const outcomes = (bodies: Record<string, unknown>[]) =>
      buildLog(numbered(bodies), NO_SOURCES).flatMap((item) =>
        item.type === 'decision' ? [[item.effect, item.outcome]] : [],
      );

    // A first attempt the response interceptor saw refused with the session: it closed as not sent, and the
    // run sends it again on a renewed session, where it lands (executor policy-session test).
    expect(
      outcomes([
        { ...at, type: 'step.started', kind: 'tool', attempt: 1 },
        { ...fee, ...refused, reading: SESSION_READING },
        { ...fee, decision: 'allowed', outcome: 'succeeded', ledgerState: 'COMMITTED' },
      ]),
    ).toEqual([
      ['blocked', NOT_SENT_SAME_KEY],
      ['allowed', 'The system did it.'],
    ]);

    // One call refused with the session, renewed and refused again, as the executor emits it: a refused
    // attempt was not sent, so it is no earlier attempt that may have landed.
    expect(
      outcomes([
        { ...at, type: 'step.started', kind: 'tool', attempt: 1 },
        { ...fee, ...refused, reading: SESSION_READING },
        { ...fee, ...refused, reading: SESSION_READING },
      ]),
    ).toEqual([
      ['blocked', NOT_SENT_SAME_KEY],
      ['blocked', NOT_SENT_SAME_KEY],
    ]);

    // The same refusal of a resend, after an attempt whose response was lost: that one may have landed.
    const afterLostResponse = outcomes([
      { ...fee, decision: 'allowed', outcome: 'unknown' },
      { ...fee, ...refused, reading: SESSION_READING },
    ]);
    expect(afterLostResponse[1]?.[1]).toMatch(
      /^This attempt was not sent, but an earlier one may have landed\./,
    );

    // A resend the engine denied says so itself.
    const deniedResend = outcomes([
      { ...fee, decision: 'allowed', outcome: 'unknown' },
      { ...fee, ...refused, reading: RESEND_READING },
    ]);
    expect(deniedResend[1]?.[1]).toMatch(/earlier one may have landed/);

    // A denial that never reached the system is no earlier landing: the approved lane's first send of the same
    // key, refused with the session, was not sent either.
    const approvedLane = outcomes([
      { ...fee, decision: 'denied', determiningPolicies: ['policy_engine'], outcome: 'not_called' },
      { ...fee, lane: 'approved', ...refused, reading: SESSION_READING },
    ]);
    expect(approvedLane[1]?.[1]).toBe(NOT_SENT_SAME_KEY);

    // A refusal whose reading the log does not know claims nothing about earlier attempts.
    const unknownReading = outcomes([{ ...fee, ...refused, reading: 'Refused.' }]);
    expect(unknownReading[0]?.[1]).toBe(
      'This attempt was not sent. The run settles the write from the ledger or waits for an operator; it is never sent again blind.',
    );
  });

  it('promises no resend of a write refused with the policy session, which on the last attempt waits for an operator', () => {
    // The executor's events, as its harness prints them, when every policy session of the run is refused: each
    // attempt is refused, renews the session and is refused again; the last one gives up with the write's
    // outcome unknown, and the element parks for an operator. Nothing was sent, and the run sends nothing more.
    const at = { stepId: 'post-fees', itemKey: '0-aa703123f992a2b6' };
    const refused = {
      ...at,
      type: 'tool.called',
      tool: 'tms___postCharge',
      lane: 'step',
      decision: 'denied',
      determiningPolicies: ['policy_engine'],
      reading: SESSION_READING,
      outcome: 'unknown',
      idempotencyKey: 'biz:8a3430ce66a2f811a9b61f82c3e329570b9cfc85b3ec4d43cfda0d1524a9ee95',
      latencyMs: 0,
    };
    const items = buildLog(
      numbered([
        ...[1, 2, 3, 4].flatMap((attempt) => [
          { ...at, type: 'step.started', kind: 'tool', attempt },
          refused,
          refused,
          {
            ...at,
            type: 'step.failed',
            attempt,
            error: attempt === 4 ? OUTCOME_UNKNOWN : RECONCILE_REQUIRED,
          },
        ]),
        { type: 'run.parked', reason: 'operator', ...at },
      ]),
      NO_SOURCES,
    );
    const refusals = items.flatMap((item) =>
      item.type === 'decision' ? [[item.effect, item.uncertain, item.outcome]] : [],
    );
    expect(refusals).toEqual(Array.from({ length: 8 }, () => ['blocked', true, NOT_SENT_SAME_KEY]));
    expect(items.slice(-2).map((item) => item.type === 'line' && [item.title, item.detail])).toEqual([
      ['post-fees · 0-aa703123f992a2b6 failed', OUTCOME_UNKNOWN.message],
      ['The run is waiting for an operator.', 'At step post-fees · 0-aa703123f992a2b6'],
    ]);
  });

  it('does not say asked again when the operator answered retry and the step parked again', () => {
    const retried = [
      ...unsettledWeight(ITEM_1, KEY_1),
      OPERATOR_PARK,
      // The retry enters the task anew: its attempts count from 1, and each looks the change up.
      ...unsettledWeight(ITEM_1, KEY_1, { looksUpFirst: true }),
      OPERATOR_PARK,
    ];
    // Before D-038 nothing marked the answer, and parks named no element; the step's own events tell the two
    // parks apart all the same.
    expect(operatorLines(numbered(retried))).toEqual([PARKED, PARKED]);
    const [before, after] = [
      retried.slice(0, retried.indexOf(OPERATOR_PARK) + 1),
      retried.slice(retried.indexOf(OPERATOR_PARK) + 1),
    ];
    expect(operatorLines(numbered([...before, RESUMED, ...after]))).toEqual([PARKED, PARKED]);
  });

  it('does not say asked again when a foreach item was continued and the next item parked', () => {
    const continued = [
      ...unsettledWeight(ITEM_1, KEY_1),
      OPERATOR_PARK,
      RESUMED,
      ...unsettledWeight(ITEM_2, KEY_2),
      OPERATOR_PARK,
    ];
    expect(operatorLines(numbered(continued))).toEqual([PARKED, PARKED]);
    // A park that names no element, as before the executor named them: without the resume, the next item's own
    // events still tell the two apart.
    expect(operatorLines(numbered(continued.filter((body) => body !== RESUMED)))).toEqual([PARKED, PARKED]);
  });

  it('says asked again for two parks with nothing between them, as a retried operator task makes them', () => {
    const delivered = [...unsettledWeight(ITEM_1, KEY_1), OPERATOR_PARK, OPERATOR_PARK, RESUMED];
    expect(operatorLines(numbered(delivered))).toEqual([PARKED, ASKED_AGAIN]);
  });

  it('says a second park for an operator at the same step asked again, at the time its request was asked', async () => {
    const workspace = fixtureWorkspace();
    const { requests } = await workspace.api.call('listOperatorRequests', { query: { state: 'open' } });
    const open = requests[0];
    if (open === undefined) {
      throw new Error('The fixtures hold no open operator request.');
    }
    const { events } = await workspace.api.call('listRunEvents', {
      params: { runId: open.runId },
      query: {},
    });
    const parks = buildLog(events, {
      decisions: [],
      policies: [],
      variants: [],
      personName: fallbackName,
    }).filter((item) => item.type === 'line' && item.title.startsWith('The run is waiting for an operator'));
    // Both deliveries name the element the request is for, as the executor names it (D-038).
    expect(parks.map((item) => item.type === 'line' && [item.title, item.detail])).toEqual([
      ['The run is waiting for an operator.', `At step correct-weight · ${open.itemKey}`],
      [
        'The run is waiting for an operator: asked again',
        `A later attempt of step correct-weight · ${open.itemKey} parked the run again. Its request replaces the earlier one.`,
      ],
    ]);
    expect(parks[1]?.time).toBe(open.requestedAt);
  });

  it('names each wait by its step and element, so two elements waiting at once are two waits', () => {
    // A read over two containers whose denial goes to an operator (executor waits.test.ts): the elements of its
    // Map run at once. Step Functions delivers the first element's operator task again while the second runs.
    const recheck = (itemKey: string) => ({ stepId: 'recheck', itemKey });
    const denied = {
      type: 'tool.called',
      tool: 'tms___getShipment',
      lane: 'step',
      decision: 'denied',
      determiningPolicies: ['policy_engine'],
      outcome: 'not_called',
      latencyMs: 40,
    };
    const park = (itemKey: string) => ({ type: 'run.parked', reason: 'operator', ...recheck(itemKey) });
    const resumed = (itemKey: string) => ({ type: 'run.resumed', ...recheck(itemKey) });
    const events = numbered([
      { ...recheck(ITEM_1), type: 'step.started', kind: 'tool', attempt: 1 },
      { ...recheck(ITEM_2), type: 'step.started', kind: 'tool', attempt: 1 },
      { ...recheck(ITEM_1), ...denied },
      park(ITEM_1),
      { ...recheck(ITEM_2), ...denied },
      park(ITEM_1),
      park(ITEM_2),
      resumed(ITEM_2),
      resumed(ITEM_1),
    ]);
    const waits = new Set(
      events.flatMap((event) =>
        event.type === 'run.parked' || event.type === 'run.resumed' ? [event.seq] : [],
      ),
    );
    const lines = buildLog(events, NO_SOURCES).flatMap((item) =>
      item.type === 'line' && waits.has(item.seq) ? [[item.title, item.detail]] : [],
    );
    expect(lines).toEqual([
      ['The run is waiting for an operator.', `At step recheck · ${ITEM_1}`],
      // The other element's call came between, and says nothing about this one's wait.
      [
        'The run is waiting for an operator: asked again',
        `A later attempt of step recheck · ${ITEM_1} parked the run again. Its request replaces the earlier one.`,
      ],
      // Parked right after the first element, and still a wait of its own.
      ['The run is waiting for an operator.', `At step recheck · ${ITEM_2}`],
      ['The run is still waiting', `The wait at step recheck · ${ITEM_2} has ended; 1 more is still open.`],
      ['The run resumes', `The wait at step recheck · ${ITEM_1} has ended.`],
    ]);
    // The screen's stamp reads the same waits: the first element still waits once the second is answered.
    const after = (count: number) => openWaits(events.slice(0, count));
    expect(after(7).map((wait) => wait.itemKey)).toEqual([ITEM_1, ITEM_2]);
    expect(after(8).map((wait) => [wait.reason, wait.stepId, wait.itemKey])).toEqual([
      ['operator', 'recheck', ITEM_1],
    ]);
    expect(after(9)).toEqual([]);
  });

  it('follows the waits as the projector does, and names what they wait for only when they agree', () => {
    const fee = { stepId: 'post-fees', itemKey: ITEM_1 };
    const read = { stepId: 'recheck', itemKey: ITEM_2 };
    const events = numbered([
      { type: 'run.parked', reason: 'approval', ...fee },
      { type: 'run.parked', reason: 'operator', ...read },
      // The same park delivered again is still one wait.
      { type: 'run.parked', reason: 'operator', ...read },
      { type: 'run.resumed', ...fee },
      { type: 'run.resumed', ...read },
      { type: 'run.parked', reason: 'operator', ...read },
      {
        type: 'run.failed',
        error: { code: 'tool_outcome_unknown', message: 'The run failed (Bosun.OutcomeUnknown).' },
        costMicroUsd: 0,
      },
    ]);
    const after = (count: number) => openWaits(events.slice(0, count));
    expect(waitingFor(after(1))).toBe('approval');
    // Waits for different things: neither names what the run waits for.
    expect(after(3).map((wait) => wait.reason)).toEqual(['approval', 'operator']);
    expect(waitingFor(after(3))).toBeUndefined();
    expect(waitingFor(after(4))).toBe('operator');
    expect(after(5)).toEqual([]);
    expect(waitingFor(after(5))).toBeUndefined();
    expect(after(6)).toHaveLength(1);
    // Once the run has ended, nothing waits.
    expect(after(7)).toEqual([]);
  });

  it('says the run resumes at the end of every wait, a rejection and an expiry too', () => {
    const at = { stepId: 'post-fees', itemKey: ITEM_1 };
    const approvalId = 'apr_01JF5000000000000000000301';
    const asked = {
      ...at,
      type: 'approval.requested',
      approvalId,
      actionHash: 'a'.repeat(64),
      requiredRole: 'ops-approver',
      expiresAt: '2026-12-14T13:00:00.000Z',
    };
    const decided = { ...at, type: 'approval.decided', approvalId, decidedBy: 'user-carla' };
    const ended = (wait: Record<string, unknown>[]) =>
      buildLog(numbered([...wait, { type: 'run.resumed', ...at }]), NO_SOURCES).at(-1);
    const resumes = {
      type: 'line',
      tone: 'plain',
      title: 'The run resumes',
      detail: `The wait at step post-fees · ${ITEM_1} has ended.`,
    };
    const approval = [asked, { type: 'run.parked', reason: 'approval', ...at }];
    expect(ended([...approval, { ...decided, verdict: 'approve' }])).toMatchObject(resumes);
    expect(ended([...approval, { ...decided, verdict: 'reject' }])).toMatchObject(resumes);
    expect(ended([...approval, { ...at, type: 'approval.expired', approvalId }])).toMatchObject(resumes);
    expect(ended([{ type: 'run.parked', reason: 'operator', ...at }])).toMatchObject(resumes);
  });

  it('keeps only the escalated role waiting when both stages share the approval id', () => {
    const at = { stepId: 'post-fees', itemKey: ITEM_1, approvalId: 'apr_01JF5000000000000000000301' };
    const asked = {
      ...at,
      type: 'approval.requested',
      actionHash: 'a'.repeat(64),
      requiredRole: 'ops-approver',
      expiresAt: '2026-12-14T13:00:00.000Z',
    };
    const moved = { ...at, type: 'approval.expired', escalatedTo: 'finance-approver' };
    const next = { ...asked, requiredRole: moved.escalatedTo, expiresAt: '2026-12-14T15:00:00.000Z' };
    const items = buildLog(numbered([asked, moved, next]), NO_SOURCES);
    renderLog(items);
    expect(screen.getAllByRole('link', { name: 'Review and decide' })).toHaveLength(1);
    expect(screen.queryByText('See the request and the decision')).toBeNull();
    expect(items.filter((item) => item.type === 'approval').map(announcement)).toEqual([
      undefined,
      'Waiting for approval by finance approver.',
    ]);
    const decision = { ...at, type: 'approval.decided', verdict: 'approve', decidedBy: 'user-carla' };
    const closed = buildLog(numbered([asked, moved, next, decision]), NO_SOURCES);
    expect(closed.filter((item) => item.type === 'approval').map((item) => item.state)).toEqual([
      'escalated',
      'approved',
    ]);
  });

  it('names the port a step left through only when the step has ports of its own', () => {
    const items = buildLog(
      numbered([
        { type: 'step.completed', stepId: 'booking', attempt: 1, port: DEFAULT_PORT },
        { type: 'step.completed', stepId: 'validate', attempt: 1, port: 'discrepancy' },
      ]),
      NO_SOURCES,
    );
    expect(items.map((item) => item.type === 'line' && [item.title, item.detail])).toEqual([
      ['booking finished', undefined],
      ['validate finished', 'Result: discrepancy'],
    ]);
  });

  it('shows a decision before its record has arrived, without a rule', async () => {
    const { events, sources } = await parkedRun();
    const items = buildLog(events, { ...sources, decisions: [] });
    const decision = items.find((item) => item.type === 'decision');
    expect(decision?.type === 'decision' && decision.rule).toBeUndefined();
  });

  it('names the rule of a denial from the policy its event names while the record has not arrived', async () => {
    const { events, sources } = await parkedRun();
    // The executor names the engine, not a policy (`policy_engine`): that shows no rule until the record comes.
    const asEmitted = buildLog(events, { ...sources, decisions: [] }).find(
      (item) => item.type === 'decision' && item.effect === 'blocked',
    );
    expect(asEmitted?.type === 'decision' && [asEmitted.rule, asEmitted.reason]).toEqual([
      undefined,
      undefined,
    ]);
    // An event that names the pack variant, with a reading, is read through the variant's policy record.
    const naming = events.map((event) =>
      event.type === 'tool.called' && event.decision === 'denied'
        ? {
            ...event,
            determiningPolicies: ['variant_run_fee_limit_50000'],
            reading: 'Fees in this run would total €540.00; the per-run limit without approval is €500.00.',
          }
        : event,
    );
    const blocked = buildLog(naming, { ...sources, decisions: [] }).find(
      (item) => item.type === 'decision' && item.effect === 'blocked',
    );
    if (blocked?.type !== 'decision') {
      throw new Error('The scripted run has no denial.');
    }
    expect(blocked.rule).toBe(
      'Per run, without approval: fees may total up to €500. Beyond that, a person with the approver role decides.',
    );
    expect(blocked.policy?.kind).toBe('variant');
    expect(blocked.reason).toBe(
      'Fees in this run would total €540.00; the per-run limit without approval is €500.00.',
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

    // The lost response: not known on either attempt, then looked up, then the recorded result, never a second
    // write.
    const weights = items.filter((item) => item.type === 'decision' && item.tool === 'tms___correctWeight');
    expect(weights.slice(0, 3).map((item) => item.type === 'decision' && item.uncertain)).toEqual([
      true,
      true,
      false,
    ]);
    expect(weights[2]?.type === 'decision' && weights[2].outcome).toContain(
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
      'Blocked: Post charge. Per run, without approval: fees may total up to €500. Beyond that, a person with the approver role decides.',
    );

    // The same items again (a poll that brought nothing new) do not change what was said.
    view.rerender(
      <MemoryRouter>
        <RunLog items={[...items.slice(0, blockedAt + 1)]} onShowPolicy={() => undefined} />
      </MemoryRouter>,
    );
    expect(live.textContent).toMatch(/^Blocked: /);
  });

  it('shows the moment a person was asked as it was then, and leaves the outcome to the decision', async () => {
    const { workspace, approval, load } = await parkedRun();
    await workspace.api.call('decideApproval', {
      params: { approvalId: approval.approvalId },
      body: { verdict: 'approve', reason: 'Three containers, three fees.' },
    });
    workspace.advance(60 * workspace.tickMs);
    const after = await load();
    renderLog(buildLog(after.events, after.sources));
    const asked = screen.getByText('A person is asked: ops approver').closest('li');
    if (asked === null) {
      throw new Error('The approval has no entry.');
    }
    expect(within(asked).queryByText('Approved')).toBeNull();
    expect(screen.getByText('A person approved')).toBeTruthy();
  });

  it('leads with an unknown outcome on a write, and says it will not be retried blind', async () => {
    const { workspace, approval, load } = await parkedRun();
    await workspace.api.call('decideApproval', {
      params: { approvalId: approval.approvalId },
      body: { verdict: 'approve', reason: 'Three containers, three fees.' },
    });
    workspace.advance(60 * workspace.tickMs);
    const after = await load();
    const items = buildLog(after.events, after.sources);
    const write = items.find((item) => item.type === 'decision' && item.tool === 'tms___correctWeight');
    if (write?.type !== 'decision') {
      throw new Error('The run has no weight correction.');
    }
    renderLog([write]);
    expect(screen.getByText('Outcome unknown')).toBeTruthy();
    expect(screen.queryByText('Allowed')).toBeNull();
    expect(screen.getByText(/it will not be retried blind/)).toBeTruthy();
    expect(screen.getByText(/^Allowed by policy\. Per correction/)).toBeTruthy();
  });

  it('leads with an unknown outcome on a lookup, and says it can be repeated safely', () => {
    // The contract allows a lookup with no answer; today's executor reports a lookup that got none as failed
    // (`toolCalledEvent`), so the event is written here as the contract shapes it, key-less as every read.
    const events = numbered([
      { type: 'step.started', stepId: 'correct-weight', itemKey: ITEM_1, kind: 'tool', attempt: 2 },
      {
        type: 'tool.called',
        stepId: 'correct-weight',
        itemKey: ITEM_1,
        tool: 'tms___findChange',
        lane: 'step',
        decision: 'allowed',
        outcome: 'unknown',
        latencyMs: 10_000,
      },
    ]);
    const lookup = buildLog(events, NO_SOURCES).find((item) => item.type === 'decision');
    if (lookup?.type !== 'decision') {
      throw new Error('The lookup is not a decision.');
    }
    expect(lookup).toMatchObject({ write: false, uncertain: true });
    renderLog([lookup]);
    expect(screen.getByText('Outcome unknown')).toBeTruthy();
    expect(screen.getByText(/A lookup changes nothing, so it can be repeated safely\./)).toBeTruthy();
    expect(screen.queryByText(/retried blind/)).toBeNull();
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
