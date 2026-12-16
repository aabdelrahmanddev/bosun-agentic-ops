import { beforeAll, describe, expect, it } from 'vitest';
import {
  buildProbes,
  checkProperty,
  checkWithinCeiling,
  init,
  OUT_OF_ENUM,
  PolicyKitError,
  type ProbeSpec,
} from '../src/index.ts';
import { AGENT, doc, GATEWAY, NO_SCOPE, policies, STEP, schema } from './fixtures.ts';

beforeAll(init);

const PAY = 'AgentCore::Action::"ledger___pay"';
const RESOURCE = `AgentCore::Gateway::"${GATEWAY}"`;
const IS_STEP = 'principal.hasTag("scope") && principal.getTag("scope") like "*lane.step*"';
const SPEC: ProbeSpec = { resource: GATEWAY, principals: [STEP, AGENT, NO_SCOPE] };

/** The most this gateway may permit: reads for anyone, payments by the step lane up to 100000 in EUR. */
const ceiling = [
  policies.permitRead,
  doc(
    'ceiling_pay',
    `permit (principal is AgentCore::OAuthUser, action == ${PAY}, resource == ${RESOURCE})
     when {
       ${IS_STEP} && context.input.currency == "EUR" &&
       context.input.amountMinor > 0 && context.input.amountMinor <= 100000
     };`,
  ),
];

const payUpTo = (id: string, limit: number) =>
  doc(
    id,
    `permit (principal is AgentCore::OAuthUser, action == ${PAY}, resource == ${RESOURCE})
     when {
       ${IS_STEP} && context.input.currency == "EUR" &&
       context.input.amountMinor > 0 && context.input.amountMinor <= ${limit}
     };`,
  );

describe('buildProbes', () => {
  const probes = buildProbes([[payUpTo('candidate', 25_000)], ceiling], schema(), SPEC);
  const amounts = new Set(
    probes.flatMap((probe) => (probe.action === 'ledger___pay' ? [probe.input.amountMinor] : [])),
  );

  it('probes just below, at and just above every integer literal of either set', () => {
    for (const value of [24_999, 25_000, 25_001, 99_999, 100_000, 100_001, -1, 0, 1]) {
      expect(amounts).toContain(value);
    }
  });

  it('probes the largest magnitudes a JSON number carries exactly', () => {
    expect(amounts).toContain(Number.MAX_SAFE_INTEGER);
    expect(amounts).toContain(Number.MIN_SAFE_INTEGER);
  });

  it('adds ratio probes around a base for a literal that may be a denominator', () => {
    const ratio = buildProbes(
      [[doc('ratio', 'permit (principal, action, resource) when { context.input.amountMinor * 10 <= 5 };')]],
      schema(),
      SPEC,
    );
    const values = new Set(ratio.map((probe) => probe.input.amountMinor));
    for (const value of [8_999, 9_000, 9_001, 9_999, 10_000, 10_001, 10_999, 11_000, 11_001]) {
      expect(values).toContain(value);
    }
  });

  it('probes every enumeration value and one value outside it, every tool and every principal', () => {
    const pays = probes.filter((probe) => probe.action === 'ledger___pay');
    expect(new Set(pays.map((probe) => probe.input.currency))).toEqual(new Set(['EUR', 'USD', OUT_OF_ENUM]));
    expect(new Set(probes.map((probe) => probe.action))).toEqual(new Set(['ledger___read', 'ledger___pay']));
    expect(new Set(probes.map((probe) => probe.principal.id))).toEqual(
      new Set([STEP.id, AGENT.id, NO_SCOPE.id]),
    );
  });

  it('probes an optional argument both present and absent', () => {
    const pays = probes.filter((probe) => probe.action === 'ledger___pay');
    expect(pays.some((probe) => 'memo' in probe.input)).toBe(true);
    expect(pays.some((probe) => !('memo' in probe.input))).toBe(true);
  });

  it('ignores numbers in comments, in strings and in window lengths', () => {
    const noisy = doc(
      'noisy',
      `// limit 777 applies
       permit (principal, action == ${PAY}, resource)
       when { context.input.account == "acc-888" }
       when temporal { formerly within 24h ${PAY}::response{ eventResource: resource } };`,
      'dogwood',
    );
    const values = new Set(buildProbes([[noisy]], schema(), SPEC).map((probe) => probe.input.amountMinor));
    for (const value of [777, 888, 24]) expect(values).not.toContain(value);
  });

  it('is deterministic', () => {
    expect(buildProbes([[payUpTo('candidate', 25_000)], ceiling], schema(), SPEC)).toEqual(probes);
  });

  it('refuses to build a grid larger than allowed, instead of truncating it', () => {
    const build = () => buildProbes([ceiling], schema(), { ...SPEC, maxProbes: 10 });
    expect(build).toThrowError(PolicyKitError);
    expect(build).toThrowError(/truncated grid would hide/);
  });
});

describe('checkWithinCeiling', () => {
  it('finds no counterexample for a set inside the ceiling, and says how many probes it evaluated', () => {
    const check = checkWithinCeiling(
      [policies.permitRead, payUpTo('candidate', 25_000)],
      ceiling,
      schema(),
      SPEC,
    );
    expect(check).toMatchObject({ proven: false, within: true, counterexampleCount: 0, counterexamples: [] });
    expect(check.probesEvaluated).toBe(
      buildProbes([[payUpTo('candidate', 25_000)], ceiling], schema(), SPEC).length,
    );
    expect(check.probesEvaluated).toBeGreaterThan(100);
  });

  it('accepts the ceiling itself', () => {
    expect(checkWithinCeiling(ceiling, ceiling, schema(), SPEC).within).toBe(true);
  });

  it('returns the smallest call the candidate allows and the ceiling denies', () => {
    const check = checkWithinCeiling([payUpTo('too_generous', 500_000)], ceiling, schema(), SPEC);
    expect(check.within).toBe(false);
    expect(check.counterexampleCount).toBeGreaterThan(0);
    const [first] = check.counterexamples;
    expect(first?.request).toMatchObject({
      principal: STEP,
      action: 'ledger___pay',
      input: { amountMinor: 100_001, currency: 'EUR' },
    });
    expect(first?.candidate).toMatchObject({ decision: 'allow', determiningPolicies: ['too_generous'] });
    expect(first?.ceiling).toMatchObject({ decision: 'deny', reason: 'default_deny' });
  });

  it('finds a candidate that is too wide in a dimension other than the amount', () => {
    const anyCurrency = doc(
      'any_currency',
      `permit (principal is AgentCore::OAuthUser, action == ${PAY}, resource == ${RESOURCE})
       when { ${IS_STEP} && context.input.amountMinor > 0 && context.input.amountMinor <= 100 };`,
    );
    const check = checkWithinCeiling([anyCurrency], ceiling, schema(), SPEC);
    expect(check.within).toBe(false);
    expect(new Set(check.counterexamples.map((example) => example.request.input.currency))).toEqual(
      new Set(['USD', OUT_OF_ENUM]),
    );

    const anyLane = doc('any_lane', `permit (principal, action == ${PAY}, resource == ${RESOURCE});`);
    const lanes = checkWithinCeiling([anyLane], ceiling, schema(), { ...SPEC, maxCounterexamples: 10_000 });
    expect(lanes.counterexamples).toHaveLength(lanes.counterexampleCount);
    expect(new Set(lanes.counterexamples.map((example) => example.request.principal.id))).toContain(
      NO_SCOPE.id,
    );
  });

  it('fails a candidate that can raise an evaluation error', () => {
    const check = checkWithinCeiling(
      [payUpTo('fine', 100), policies.forbidOverflowing],
      ceiling,
      schema(),
      SPEC,
    );
    expect(check.within).toBe(false);
    expect(check.counterexampleCount).toBe(0);
    expect(check.candidateErrors.length).toBeGreaterThan(0);
    expect(check.candidateErrors[0]?.candidate.errors.join(' ')).toContain('overflow');
  });

  it('leaves a temporal forbid of the candidate out, which can only make the candidate look wider', () => {
    const check = checkWithinCeiling(
      [payUpTo('candidate', 25_000), policies.forbidSumOver50000],
      ceiling,
      schema(),
      SPEC,
    );
    expect(check.within).toBe(true);
    expect(check.ignoredTemporalForbids).toEqual(['forbid_sum_over_50000']);
  });

  it('refuses to run on a temporal permit or a temporal ceiling', () => {
    const permit = checkWithinCeiling([policies.permitPayAfterRead], ceiling, schema(), SPEC);
    expect(permit).toMatchObject({ within: false, probesEvaluated: 0 });
    expect(permit.unsupported).toEqual([
      { policyId: 'permit_pay_after_read', reason: 'a temporal permit cannot be bounded call by call' },
    ]);

    const temporalCeiling = checkWithinCeiling(
      [policies.permitRead],
      [policies.forbidThirdPay],
      schema(),
      SPEC,
    );
    expect(temporalCeiling).toMatchObject({ within: false, probesEvaluated: 0 });
    expect(temporalCeiling.unsupported[0]?.policyId).toBe('forbid_third_pay');
  });
});

describe('checkWithinCeiling on a set that does not load', () => {
  it('does not run and says why', () => {
    const broken = doc('broken', 'permit (principal, action');
    const check = checkWithinCeiling([broken], ceiling, schema(), SPEC);
    expect(check).toMatchObject({ within: false, probesEvaluated: 0 });
    expect(check.unsupported[0]?.policyId).toBe('*');
    expect(check.unsupported[0]?.reason).toContain('broken');
  });
});

describe('checkProperty', () => {
  const noUsd = doc(
    'property_no_usd',
    `forbid (principal, action == ${PAY}, resource == ${RESOURCE}) when { context.input.currency != "EUR" };`,
  );

  it('holds when the set allows nothing the property forbids', () => {
    const check = checkProperty(
      [policies.permitPayAnyone, policies.forbidUsd, noUsdGuard()],
      noUsd,
      schema(),
      SPEC,
    );
    expect(check).toMatchObject({ proven: false, within: true });
    expect(check.probesEvaluated).toBeGreaterThan(0);
  });

  it('returns a call that breaks the property', () => {
    const check = checkProperty([policies.permitPayAnyone, policies.forbidUsd], noUsd, schema(), SPEC);
    expect(check.within).toBe(false);
    expect(check.counterexamples[0]?.request.input.currency).toBe(OUT_OF_ENUM);
    expect(check.counterexamples[0]?.ceiling.determiningPolicies).toEqual(['property_no_usd']);
  });

  it('refuses a property that is not a plain forbid', () => {
    expect(checkProperty([policies.permitRead], policies.permitRead, schema(), SPEC).unsupported).toEqual([
      { policyId: 'permit_read', reason: 'a property must be a plain Cedar forbid policy' },
    ]);
    expect(checkProperty([policies.permitRead], policies.forbidThirdPay, schema(), SPEC).within).toBe(false);
  });

  function noUsdGuard() {
    return doc(
      'forbid_other_currencies',
      `forbid (principal, action == ${PAY}, resource == ${RESOURCE})
       unless { context.input.currency == "EUR" || context.input.currency == "USD" };`,
    );
  }
});
