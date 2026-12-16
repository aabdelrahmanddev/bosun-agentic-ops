import { beforeAll, describe, expect, it } from 'vitest';
import { init, replayDiff, replaySession } from '../src/index.ts';
import { AGENT, pay, policies, read, STEP, schema, session } from './fixtures.ts';

beforeAll(init);

const decisions = (replay: ReturnType<typeof replaySession>) =>
  replay.outcomes.map((outcome) => outcome.decision);

describe('replaySession', () => {
  it('evaluates a count over the requests of the session, this one included', () => {
    const set = [policies.permitPayAnyone, policies.forbidThirdPay];
    const replay = replaySession(session([pay(STEP, 1), pay(STEP, 1), pay(STEP, 1)]), set, schema());
    expect(decisions(replay)).toEqual(['allow', 'allow', 'deny']);
    expect(replay.firstDenial).toBe(2);
    expect(replay.outcomes[2]).toMatchObject({
      index: 2,
      reason: 'forbid',
      determiningPolicies: ['forbid_third_pay'],
    });
  });

  it('evaluates a sum over the completed calls plus this call, at the boundary', () => {
    const set = [policies.permitPayStep, policies.forbidSumOver50000];
    const atLimit = replaySession(
      session([pay(STEP, 25_000), pay(STEP, 20_000), pay(STEP, 5_000)]),
      set,
      schema(),
    );
    expect(decisions(atLimit)).toEqual(['allow', 'allow', 'allow']);
    expect(atLimit.firstDenial).toBeNull();

    const over = replaySession(
      session([pay(STEP, 25_000), pay(STEP, 20_000), pay(STEP, 5_001)]),
      set,
      schema(),
    );
    expect(decisions(over)).toEqual(['allow', 'allow', 'deny']);
    expect(over.outcomes[2]?.determiningPolicies).toEqual(['forbid_sum_over_50000']);
  });

  it('does not count a call that this set denies, whatever the recording says', () => {
    const set = [policies.permitPayStep, policies.forbidSumOver50000];
    // The recording shows a response for every call. Under this set the third call is denied, so its
    // amount is not part of the total the fourth call is measured against.
    const calls = session([pay(STEP, 20_000), pay(STEP, 20_000), pay(STEP, 20_000), pay(STEP, 10_000)]);
    expect(decisions(replaySession(calls, set, schema()))).toEqual(['allow', 'allow', 'deny', 'allow']);
  });

  it('does not count a call the tool never answered', () => {
    const set = [policies.permitPayStep, policies.forbidSumOver50000];
    const calls = session([pay(STEP, 25_000), pay(STEP, 25_000), pay(STEP, 25_000)], (index) => index !== 0);
    expect(decisions(replaySession(calls, set, schema()))).toEqual(['allow', 'allow', 'allow']);
  });

  it('sees a response only once it has happened, when calls overlap', () => {
    const set = [policies.permitPayStep, policies.forbidSumOver50000];
    const [first, second, third] = [pay(STEP, 25_000), pay(STEP, 25_000), pay(STEP, 25_000)];
    // The second call is made while the first is still running, so only the third sees both as completed.
    const calls = [
      { ...first, at: 100, respondedAt: 110 },
      { ...second, at: 105, respondedAt: 111 },
      { ...third, at: 120, respondedAt: 121 },
    ];
    expect(decisions(replaySession(calls, set, schema()))).toEqual(['allow', 'allow', 'deny']);
  });

  it('applies a temporal permit that looks for an earlier response', () => {
    const set = [policies.permitRead, policies.permitPayAfterRead];
    expect(decisions(replaySession(session([pay(STEP, 1)]), set, schema()))).toEqual(['deny']);
    expect(decisions(replaySession(session([read(STEP), pay(STEP, 1)]), set, schema()))).toEqual([
      'allow',
      'allow',
    ]);
    const unanswered = session([read(STEP), pay(STEP, 1)], () => false);
    expect(decisions(replaySession(unanswered, set, schema()))).toEqual(['allow', 'deny']);
  });

  it('scopes the history to the principal by default and to the session on request', () => {
    const set = [policies.permitRead, policies.permitPayAfterRead];
    const calls = session([read(AGENT), pay(STEP, 1)]);
    expect(decisions(replaySession(calls, set, schema()))).toEqual(['allow', 'deny']);
    expect(decisions(replaySession(calls, set, schema(), { history: 'session' }))).toEqual([
      'allow',
      'allow',
    ]);
  });

  it('denies a call that is out of order and carries on with the rest', () => {
    const set = [policies.permitPayAnyone, policies.forbidThirdPay];
    const [first, second, third] = session([pay(STEP, 1), pay(STEP, 1), pay(STEP, 1)]);
    if (first === undefined || second === undefined || third === undefined)
      throw new Error('three calls expected');
    const replay = replaySession([first, { ...second, at: first.at - 1 }, third], set, schema());
    expect(decisions(replay)).toEqual(['allow', 'deny', 'allow']);
    expect(replay.outcomes[1]).toMatchObject({ reason: 'error' });
  });

  it('allows nothing once a response cannot be placed in the history', () => {
    const set = [policies.permitPayStep, policies.forbidSumOver50000];
    const [first, second] = session([pay(STEP, 1), pay(STEP, 1)]);
    if (first === undefined || second === undefined) throw new Error('two calls expected');
    const replay = replaySession([{ ...first, respondedAt: first.at - 5 }, second], set, schema());
    expect(decisions(replay)).toEqual(['allow', 'deny']);
    expect(replay.outcomes[1]?.errors[0]).toContain('history is incomplete');
  });

  it('replays a plain Cedar set call by call', () => {
    const replay = replaySession(
      session([read(STEP), pay(STEP, 25_000), pay(STEP, 25_001), pay(AGENT, 1)]),
      [policies.permitRead, policies.permitPayStep],
      schema(),
    );
    expect(decisions(replay)).toEqual(['allow', 'allow', 'deny', 'deny']);
    expect(replay.firstDenial).toBe(2);
  });
});

describe('replayDiff', () => {
  const calls = session([read(STEP), pay(STEP, 25_000), pay(STEP, 25_000), pay(STEP, 25_000)]);

  it('lists the calls a new policy would deny', () => {
    const before = [policies.permitRead, policies.permitPayStep];
    const diff = replayDiff(calls, before, [...before, policies.forbidSumOver50000], schema());
    expect(diff.evaluated).toBe(4);
    expect(diff.changes).toHaveLength(1);
    expect(diff.changes[0]).toMatchObject({ index: 3, change: 'newly_denied' });
    expect(diff.changes[0]?.before.decision).toBe('allow');
    expect(diff.changes[0]?.after.determiningPolicies).toEqual(['forbid_sum_over_50000']);
    expect(diff.changes[0]?.call).toBe(calls[3]);
  });

  it('lists the calls a new policy would allow', () => {
    const diff = replayDiff(
      calls,
      [policies.permitRead],
      [policies.permitRead, policies.permitPayStep],
      schema(),
    );
    expect(diff.changes.map((change) => [change.index, change.change])).toEqual([
      [1, 'newly_allowed'],
      [2, 'newly_allowed'],
      [3, 'newly_allowed'],
    ]);
  });

  it('reports no change between a set and itself', () => {
    const set = [policies.permitRead, policies.permitPayStep, policies.forbidSumOver50000];
    expect(replayDiff(calls, set, set, schema()).changes).toEqual([]);
  });
});
