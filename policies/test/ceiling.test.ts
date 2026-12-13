import { checkProperty, checkWithinCeiling } from '@bosun/policy-kit';
import { beforeAll, describe, expect, it } from 'vitest';
import { lanePrincipal } from '../src/index.ts';
import { type Freight, loadFreight } from './support.ts';

let freight: Freight;
beforeAll(async () => {
  freight = await loadFreight();
});

/** Each check evaluates some ten thousand requests, twice where the candidate allows. */
const SLOW = { timeout: 60_000 };

/**
 * These are bounded checks on a probe grid, not proofs (docs/DECISIONS.md D-010). "Passes" below means: no
 * probe of the grid is a counterexample.
 */
describe('the bounded ceiling check', () => {
  it('passes for the pack itself, whichever variant the tenant selects', SLOW, () => {
    // The three variants are temporal forbids, which the check leaves out, so one run covers all three.
    const candidate = [...freight.rendered.permits, ...freight.rendered.variants];
    const check = checkWithinCeiling(candidate, freight.rendered.ceiling, freight.schema, freight.probes);
    expect(check).toMatchObject({
      proven: false,
      within: true,
      counterexampleCount: 0,
      candidateErrors: [],
      unsupported: [],
      ignoredTemporalForbids: [
        'variant_run_fee_limit_25000',
        'variant_run_fee_limit_50000',
        'variant_run_fee_limit_100000',
      ],
    });
    expect(check.probesEvaluated).toBeGreaterThan(5_000);
  });

  it('passes for the first custom example, which only forbids', SLOW, () => {
    const candidate = [...freight.demo.tenant, freight.custom.lowerWeight];
    const check = checkWithinCeiling(candidate, freight.rendered.ceiling, freight.schema, freight.probes);
    expect(check).toMatchObject({
      within: true,
      counterexampleCount: 0,
      candidateErrors: [],
      unsupported: [],
    });
    expect(check.probesEvaluated).toBeGreaterThan(5_000);
  });

  it(
    'rejects "allow re-weigh fees up to EUR 5,000 per call" with the smallest fee that breaks the ceiling',
    SLOW,
    () => {
      const candidate = [...freight.demo.tenant, freight.custom.feeUpTo5000];
      const check = checkWithinCeiling(candidate, freight.rendered.ceiling, freight.schema, freight.probes);
      expect(check.within).toBe(false);
      expect(check.counterexampleCount).toBeGreaterThan(0);
      const [first] = check.counterexamples;
      expect(first?.request).toMatchObject({
        principal: lanePrincipal('step'),
        action: 'tms___postCharge',
        // EUR 1,000.01: one minor unit above the pack's ceiling for a charge without approval.
        input: { chargeType: 'REWEIGH_FEE', currency: 'EUR', amountMinor: 100_001 },
      });
      expect(first?.candidate).toMatchObject({
        decision: 'allow',
        determiningPolicies: ['custom_reweigh_fee_up_to_5000'],
      });
      expect(first?.ceiling).toMatchObject({ decision: 'deny', reason: 'default_deny' });
      // Every counterexample is a step-lane re-weigh fee in euro between the ceiling and the rule's own limit.
      for (const { request } of check.counterexamples) {
        expect(request.principal).toEqual(lanePrincipal('step'));
        expect(request.input.amountMinor).toBeGreaterThan(100_000);
        expect(request.input.amountMinor).toBeLessThanOrEqual(500_000);
      }
    },
  );

  it(
    'would miss that rule if the baseline were left in the candidate, which is why it is left out',
    SLOW,
    () => {
      const candidate = [...freight.demo.enforced, freight.custom.feeUpTo5000];
      const check = checkWithinCeiling(candidate, freight.rendered.ceiling, freight.schema, freight.probes);
      expect(check.within).toBe(true);
    },
  );
});

describe('the property of the first custom example', () => {
  it('holds for the tenant set with the custom policy', SLOW, () => {
    const candidate = [...freight.demo.enforced, freight.custom.lowerWeight];
    const check = checkProperty(
      candidate,
      freight.custom.lowerWeightProperty,
      freight.schema,
      freight.probes,
    );
    expect(check).toMatchObject({ proven: false, within: true, counterexampleCount: 0, unsupported: [] });
    expect(check.probesEvaluated).toBeGreaterThan(5_000);
  });

  it('does not hold without it, so the policy changes the set and the property is not empty', SLOW, () => {
    const check = checkProperty(
      freight.demo.enforced,
      freight.custom.lowerWeightProperty,
      freight.schema,
      freight.probes,
    );
    expect(check.within).toBe(false);
    const [first] = check.counterexamples;
    expect(first?.request.principal).toEqual(lanePrincipal('step'));
    expect(first?.request.action).toBe('tms___correctWeight');
    expect(Number(first?.request.input.correctedKg)).toBeLessThan(Number(first?.request.input.declaredKg));
    expect(first?.ceiling.determiningPolicies).toEqual(['property_lower_weight_needs_approval']);
  });
});
