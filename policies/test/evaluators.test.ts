import { buildProbes, type PolicyDoc, replaySession } from '@bosun/policy-kit';
import { beforeAll, describe, expect, it } from 'vitest';
import { type Freight, loadFreight } from './support.ts';

let freight: Freight;
beforeAll(async () => {
  freight = await loadFreight();
});

/**
 * A set with a temporal policy is decided by the Dogwood evaluator on a rewritten form of each policy
 * (claims as attributes, `callerResource`). This compares that path with Cedar itself, which reads the
 * claims as real tags, on every probe of the grid and every plain Cedar policy of the pack. It is the
 * evidence that the rewrite does not change what a pack policy decides.
 */
describe('the two evaluators agree on the plain Cedar policies of the pack', () => {
  it('gives the same decision and the same determining policies on every probe', { timeout: 120_000 }, () => {
    const cedarOnly = [
      ...freight.rendered.baseline,
      ...freight.rendered.permits,
      ...freight.rendered.ceiling,
      freight.custom.lowerWeight,
      freight.custom.feeUpTo5000,
    ];
    const asDogwood: PolicyDoc[] = cedarOnly.map((policy) => ({ ...policy, language: 'dogwood' }));
    const probes = buildProbes([cedarOnly], freight.schema, freight.probes).map((probe) => ({
      ...probe,
      at: 0,
    }));
    const viaCedar = replaySession(probes, cedarOnly, freight.schema).outcomes;
    const viaDogwood = replaySession(probes, asDogwood, freight.schema).outcomes;
    expect(viaDogwood).toHaveLength(probes.length);

    const differing = probes.flatMap((probe, index) => {
      const [cedar, dogwood] = [viaCedar[index], viaDogwood[index]];
      const same =
        cedar?.decision === dogwood?.decision &&
        cedar?.reason === dogwood?.reason &&
        cedar?.determiningPolicies.join() === dogwood?.determiningPolicies.join();
      return same ? [] : [{ probe, cedar, dogwood }];
    });
    expect(differing).toEqual([]);

    // The comparison means something only if the grid reaches allows, forbids and default denies.
    const reasons = new Set(viaCedar.map((outcome) => outcome.reason));
    expect(reasons).toEqual(new Set(['permit', 'forbid', 'default_deny']));
  });
});
