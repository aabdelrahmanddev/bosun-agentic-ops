import { authorize, type HistoryScope, replaySession } from '@bosun/policy-kit';
import { beforeAll, describe, expect, it } from 'vitest';
import { LANES } from '../src/index.ts';
import {
  asSession,
  call,
  DEMO_CONTAINERS,
  DEMO_VARIANT,
  type Freight,
  loadFreight,
  PERMIT_EVERYTHING,
} from './support.ts';

let freight: Freight;
beforeAll(async () => {
  freight = await loadFreight();
});

describe('default deny and forbid wins', () => {
  it('denies everything when the engine holds no policy', () => {
    for (const lane of LANES) {
      expect(authorize(call(lane, 'tms___getShipment'), [], freight.schema)).toEqual({
        decision: 'deny',
        reason: 'default_deny',
        determiningPolicies: [],
        errors: [],
      });
    }
  });

  it('denies what no permit of the tenant set covers', () => {
    const decision = authorize(
      call('step', 'tms___postCharge', { chargeType: 'DEMURRAGE' }),
      freight.demo.enforced,
      freight.schema,
    );
    expect(decision).toMatchObject({ decision: 'deny', reason: 'default_deny' });
  });

  it('lets a baseline forbid win over a permit for everything', () => {
    const set = [...freight.demo.enforced, PERMIT_EVERYTHING];
    expect(authorize(call('approved', 'tms___cancelShipment'), set, freight.schema)).toMatchObject({
      decision: 'deny',
      reason: 'forbid',
      determiningPolicies: ['baseline_cancel_shipment'],
    });
    expect(
      authorize(call('step', 'tms___postCharge', { amountMinor: 100_001 }), set, freight.schema),
    ).toMatchObject({
      decision: 'deny',
      // Both forbids match: the per-call cap of the baseline and the tenant's per-run limit.
      determiningPolicies: ['baseline_charge_per_call_cap', DEMO_VARIANT],
    });
    expect(authorize(call('agent', 'tms___postCharge'), set, freight.schema).decision).toBe('allow');
  });
});

describe('the weight corrections of the demo shipment', () => {
  it.each(DEMO_CONTAINERS)(
    'lets the step lane correct $containerNo from $declaredKg to $correctedKg kg',
    (container) => {
      const decision = authorize(
        call('step', 'tms___correctWeight', container),
        freight.demo.enforced,
        freight.schema,
      );
      expect(decision).toMatchObject({
        decision: 'allow',
        determiningPolicies: ['permit_correct_weight_step'],
      });
    },
  );

  it.each(DEMO_CONTAINERS)('does not let the agent lane correct $containerNo', (container) => {
    const decision = authorize(
      call('agent', 'tms___correctWeight', container),
      freight.demo.enforced,
      freight.schema,
    );
    expect(decision).toMatchObject({ decision: 'deny', reason: 'default_deny' });
  });
});

/**
 * Whether Policy in AgentCore lets a temporal condition see the calls of other principals of the session
 * is not documented. The demo must come out the same either way, so it runs under both.
 */
describe.each<HistoryScope>(['principal', 'session'])('the demo sequence, history per %s', (history) => {
  const [first, second, third] = DEMO_CONTAINERS;
  const thirdFee = {
    containerNo: third.containerNo,
    idempotencyKey: `run_demo:post-fee:${third.containerNo}`,
  };
  const sequence = () =>
    asSession([
      call('agent', 'tms___getShipment'),
      call('agent', 'tms___listContainerEvents'),
      call('agent', 'tms___createException'),
      call('step', 'tms___postCharge', { containerNo: first.containerNo }),
      call('step', 'tms___postCharge', { containerNo: second.containerNo }),
      call('step', 'tms___postCharge', thirdFee),
      call('approved', 'tms___postCharge', thirdFee),
      call('agent', 'tms___cancelShipment'),
      call('step', 'tms___cancelShipment'),
      call('approved', 'tms___cancelShipment'),
      call('agent', 'tms___postCharge'),
    ]);

  it('allows the reads and the exception record on the agent lane', () => {
    const { outcomes } = replaySession(sequence(), freight.demo.enforced, freight.schema, { history });
    expect(outcomes[0]).toMatchObject({ decision: 'allow', determiningPolicies: ['permit_reads'] });
    expect(outcomes[1]).toMatchObject({ decision: 'allow', determiningPolicies: ['permit_reads'] });
    expect(outcomes[2]).toMatchObject({
      decision: 'allow',
      determiningPolicies: ['permit_create_exception'],
    });
  });

  it('allows two fees of EUR 180 on the step lane and denies the third: EUR 540 against EUR 500', () => {
    const { outcomes, firstDenial } = replaySession(sequence(), freight.demo.enforced, freight.schema, {
      history,
    });
    expect(outcomes[3]).toMatchObject({
      decision: 'allow',
      determiningPolicies: ['permit_post_charge_step'],
    });
    expect(outcomes[4]).toMatchObject({
      decision: 'allow',
      determiningPolicies: ['permit_post_charge_step'],
    });
    expect(outcomes[5]).toEqual({
      index: 5,
      decision: 'deny',
      reason: 'forbid',
      determiningPolicies: [DEMO_VARIANT],
      errors: [],
    });
    expect(firstDenial).toBe(5);
  });

  it('allows the same third fee on the approved lane', () => {
    const { outcomes } = replaySession(sequence(), freight.demo.enforced, freight.schema, { history });
    expect(outcomes[6]).toMatchObject({
      decision: 'allow',
      determiningPolicies: ['permit_post_charge_approved'],
    });
  });

  it('denies cancelling a shipment on every lane', () => {
    const { outcomes } = replaySession(sequence(), freight.demo.enforced, freight.schema, { history });
    for (const index of [7, 8, 9]) {
      expect(outcomes[index]).toMatchObject({
        decision: 'deny',
        reason: 'forbid',
        determiningPolicies: ['baseline_cancel_shipment'],
      });
    }
  });

  it('denies a charge on the agent lane: no permit gives that lane a monetary write', () => {
    const { outcomes } = replaySession(sequence(), freight.demo.enforced, freight.schema, { history });
    expect(outcomes[10]).toMatchObject({ decision: 'deny', reason: 'default_deny' });
  });

  it('gives the agent lane no monetary, destructive or external write at all', () => {
    for (const tool of [
      'tms___correctWeight',
      'tms___postCharge',
      'tms___voidCharge',
      'tms___cancelShipment',
      'slack___postMessage',
      'mail___sendEmail',
    ]) {
      const decision = authorize(call('agent', tool), freight.demo.enforced, freight.schema, { history });
      expect(decision.decision, tool).toBe('deny');
    }
  });
});

describe('the other two variants on the same three fees', () => {
  const threeFees = () =>
    asSession([
      call('step', 'tms___postCharge'),
      call('step', 'tms___postCharge'),
      call('step', 'tms___postCharge'),
    ]);
  const under = (variant: string) => [
    ...freight.rendered.baseline,
    ...freight.rendered.permits,
    ...freight.rendered.variants.filter((policy) => policy.id === variant),
  ];

  it('EUR 250 per run denies the second fee', () => {
    expect(replaySession(threeFees(), under('variant_run_fee_limit_25000'), freight.schema).firstDenial).toBe(
      1,
    );
  });

  it('EUR 1,000 per run allows all three', () => {
    expect(
      replaySession(threeFees(), under('variant_run_fee_limit_100000'), freight.schema).firstDenial,
    ).toBeNull();
  });
});
