import { describe, expect, it } from 'vitest';
import { authorize, PolicyKitError, replaySession, validatePolicySet } from '../src/index.ts';
import { policies, read, STEP, schema, session } from './fixtures.ts';

/** This file never calls `init()`: Vitest gives each test file its own module instances. */
describe('before init()', () => {
  it('denies instead of throwing on a decision path', () => {
    const decision = authorize(read(STEP), [policies.permitRead], schema());
    expect(decision).toMatchObject({ decision: 'deny', reason: 'error', determiningPolicies: [] });
    expect(decision.errors[0]).toContain('not initialised');
    expect(replaySession(session([read(STEP)]), [policies.permitRead], schema()).firstDenial).toBe(0);
  });

  it('throws on a function that decides nothing', () => {
    expect(() => validatePolicySet([policies.permitRead], schema())).toThrowError(PolicyKitError);
  });
});
