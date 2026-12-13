import { type HistoryScope, replayDiff, replaySession } from '@bosun/policy-kit';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadSessions, toSessionCalls } from '../src/index.ts';
import { DEMO_VARIANT, type Freight, GATEWAY_ARN, loadFreight } from './support.ts';

let freight: Freight;
beforeAll(async () => {
  freight = await loadFreight();
});

const sessions = loadSessions().map((session) => ({
  id: session.id,
  calls: toSessionCalls(session, GATEWAY_ARN),
}));

describe.each<HistoryScope>(['principal', 'session'])(
  'replay of the recorded sessions, history per %s',
  (history) => {
    it('passes six sessions and denies one at its fourth call, under the EUR 500 variant', () => {
      const firstDenials = Object.fromEntries(
        sessions.map(({ id, calls }) => [
          id,
          replaySession(calls, freight.demo.enforced, freight.schema, { history }).firstDenial,
        ]),
      );
      expect(firstDenials).toEqual({
        'session-0001': null,
        'session-0002': null,
        'session-0003': null,
        'session-0004': null,
        'session-0005': null,
        'session-0006': null,
        // Index 3 is the fourth call: the third fee, which would take the run to EUR 540.
        'session-0007': 3,
      });
    });

    it('names the per-run limit as the reason, and decides the rest of that session', () => {
      const seventh = sessions.find(({ id }) => id === 'session-0007');
      if (seventh === undefined) throw new Error('session-0007 is missing');
      const { outcomes } = replaySession(seventh.calls, freight.demo.enforced, freight.schema, { history });
      expect(outcomes.map((outcome) => outcome.decision)).toEqual([
        'allow',
        'allow',
        'allow',
        'deny',
        'allow',
        'allow',
      ]);
      expect(outcomes[3]).toMatchObject({ reason: 'forbid', determiningPolicies: [DEMO_VARIANT] });
    });

    it('raises no evaluation error on any recorded call', () => {
      for (const { id, calls } of sessions) {
        const { outcomes } = replaySession(calls, freight.demo.enforced, freight.schema, { history });
        expect(
          outcomes.flatMap((outcome) => outcome.errors),
          id,
        ).toEqual([]);
      }
    });
  },
);

describe('replay difference for the custom rule "a weight correction that lowers the declared weight needs approval"', () => {
  it('stops one of the seven sessions, at the correction that lowers the weight', () => {
    const before = freight.demo.enforced;
    const after = [...before, freight.custom.lowerWeight];
    const changed = sessions.flatMap(({ id, calls }) =>
      replayDiff(calls, before, after, freight.schema).changes.map((change) => ({ id, ...change })),
    );
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({
      id: 'session-0004',
      index: 3,
      change: 'newly_denied',
      call: { action: 'tms___correctWeight', input: { declaredKg: 7400, correctedKg: 6900 } },
    });
    expect(changed[0]?.after.determiningPolicies).toEqual(['custom_lower_weight_needs_approval']);
  });

  it('counts every recorded call it evaluated', () => {
    const total = sessions.reduce(
      (sum, { calls }) =>
        sum + replayDiff(calls, freight.demo.enforced, freight.demo.enforced, freight.schema).evaluated,
      0,
    );
    expect(total).toBe(52);
  });
});
