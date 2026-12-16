import { type Decision, type PolicyDoc, replaySession } from '@bosun/policy-kit';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadCustomExamples } from '../src/index.ts';
import { CASES, type PolicyCase } from './cases.ts';
import { asSession, type Freight, loadFreight, PERMIT_EVERYTHING } from './support.ts';

let freight: Freight;
beforeAll(async () => {
  freight = await loadFreight();
});

/** The policy alone, or beside a permit for everything when it is a forbid, deciding the last call of a case. */
function decide(policy: PolicyDoc, policyCase: PolicyCase, calls: PolicyCase['allow']): Decision {
  const set = policyCase.effect === 'forbid' ? [PERMIT_EVERYTHING, policy] : [policy];
  const outcome = replaySession(asSession(calls), set, freight.schema).outcomes.at(-1);
  if (outcome === undefined) throw new Error('a case needs at least one call');
  return outcome;
}

describe('every policy has an allow case and a deny case', () => {
  it('has cases for exactly the policies of the pack and of the custom examples', () => {
    const expected = [
      ...freight.pack.manifest.policies.map((policy) => policy.id),
      ...loadCustomExamples().flatMap((example) =>
        example.property === undefined ? [example.id] : [example.id, example.property.id],
      ),
    ];
    expect(Object.keys(CASES).sort()).toEqual(expected.sort());
  });

  describe.each(Object.entries(CASES))('%s', (policyId, policyCase) => {
    const policy = (): PolicyDoc => {
      const found = freight.byId.get(policyId);
      if (found === undefined) throw new Error(`no policy "${policyId}"`);
      return found;
    };

    it('allows its allow case', () => {
      expect(decide(policy(), policyCase, policyCase.allow)).toEqual({
        index: policyCase.allow.length - 1,
        decision: 'allow',
        reason: 'permit',
        determiningPolicies: [policyCase.effect === 'permit' ? policyId : PERMIT_EVERYTHING.id],
        errors: [],
      });
    });

    it('denies its deny case, for its own reason', () => {
      expect(decide(policy(), policyCase, policyCase.deny)).toEqual({
        index: policyCase.deny.length - 1,
        decision: 'deny',
        reason: policyCase.effect === 'permit' ? 'default_deny' : 'forbid',
        determiningPolicies: policyCase.effect === 'permit' ? [] : [policyId],
        errors: [],
      });
    });
  });
});
