import { beforeAll, describe, expect, it } from 'vitest';
import { authorize, type Decision, init, type PolicyDoc } from '../src/index.ts';
import { AGENT, doc, GATEWAY, NO_SCOPE, pay, policies, read, STEP, schema } from './fixtures.ts';

beforeAll(init);

/** The same policies marked as Dogwood, which sends the set through the Dogwood evaluator and its local form. */
function viaDogwood(set: readonly PolicyDoc[]): PolicyDoc[] {
  return set.map((policy) => ({ ...policy, language: 'dogwood' }));
}

const EVALUATORS: readonly [string, (set: readonly PolicyDoc[]) => readonly PolicyDoc[]][] = [
  ['Cedar', (set) => set],
  ['Dogwood', viaDogwood],
];

function expectErrorDeny(decision: Decision, fragment: string): void {
  expect(decision).toMatchObject({ decision: 'deny', reason: 'error', determiningPolicies: [] });
  expect(decision.errors.join(' | ')).toContain(fragment);
}

describe.each(EVALUATORS)('authorize on the %s evaluator', (_name, prepare) => {
  const set = prepare([
    policies.permitRead,
    policies.permitPayStep,
    policies.permitPayAnyone,
    policies.forbidUsd,
  ]);

  it('denies by default: an empty set permits nothing', () => {
    const decision = authorize(read(STEP), prepare([]), schema());
    expect(decision).toEqual({
      decision: 'deny',
      reason: 'default_deny',
      determiningPolicies: [],
      errors: [],
    });
  });

  it('denies a call no permit matches', () => {
    const decision = authorize(
      pay(AGENT, 100),
      prepare([policies.permitRead, policies.permitPayStep]),
      schema(),
    );
    expect(decision).toMatchObject({ decision: 'deny', reason: 'default_deny' });
  });

  it('allows with the ids of every permit that matched', () => {
    expect(authorize(pay(STEP, 25_000), set, schema())).toEqual({
      decision: 'allow',
      reason: 'permit',
      determiningPolicies: ['permit_pay_anyone', 'permit_pay_step'],
      errors: [],
    });
    expect(authorize(pay(STEP, 25_001), set, schema()).determiningPolicies).toEqual(['permit_pay_anyone']);
  });

  it('lets a forbid win over any permit, and names the forbid', () => {
    expect(authorize(pay(STEP, 100, { currency: 'USD' }), set, schema())).toEqual({
      decision: 'deny',
      reason: 'forbid',
      determiningPolicies: ['forbid_usd'],
      errors: [],
    });
  });

  it('reads the lane from the scope claim, and treats a missing claim as no lane', () => {
    const stepOnly = prepare([policies.permitPayStep]);
    expect(authorize(pay(STEP, 100), stepOnly, schema()).decision).toBe('allow');
    expect(authorize(pay(AGENT, 100), stepOnly, schema()).decision).toBe('deny');
    expect(authorize(pay(NO_SCOPE, 100), stepOnly, schema()).decision).toBe('deny');
  });

  it('denies when a policy errors, although Cedar alone would skip the forbid and allow', () => {
    const decision = authorize(
      pay(STEP, 100),
      prepare([policies.permitPayAnyone, policies.forbidOverflowing]),
      schema(),
    );
    expectErrorDeny(decision, 'overflow');
  });

  it('denies a request that does not match the tool schema', () => {
    const anyone = prepare([policies.permitRead, policies.permitPayAnyone]);
    expectErrorDeny(authorize(pay(STEP, 100, { amountMinor: 'a lot' }), anyone, schema()), '');
    expectErrorDeny(authorize(pay(STEP, 100, { unknownArgument: 1 }), anyone, schema()), '');
    expectErrorDeny(
      authorize(
        { principal: STEP, action: 'ledger___pay', resource: GATEWAY, input: { account: 'a' } },
        anyone,
        schema(),
      ),
      '',
    );
    expectErrorDeny(
      authorize({ ...read(STEP), action: 'ledger___delete' }, anyone, schema()),
      'ledger___delete',
    );
  });

  it('denies values a policy could not compare exactly, and escapes hidden in an argument', () => {
    const anyone = prepare([policies.permitPayAnyone]);
    expectErrorDeny(authorize(pay(STEP, 10.5), anyone, schema()), 'not an integer');
    expectErrorDeny(authorize(pay(STEP, 2 ** 60), anyone, schema()), 'not an integer');
    expectErrorDeny(
      authorize(
        pay(STEP, 100, { account: { __entity: { type: 'AgentCore::OAuthUser', id: 'x' } } }),
        anyone,
        schema(),
      ),
      'may not start with "__"',
    );
  });

  it('denies every call when the set cannot be loaded', () => {
    expectErrorDeny(
      authorize(read(STEP), prepare([policies.permitRead, policies.permitRead]), schema()),
      'used twice',
    );
    expectErrorDeny(
      authorize(read(STEP), prepare([doc('broken', 'permit (principal, action')]), schema()),
      '',
    );
  });
});

describe('authorize on more policy sets than Cedar keeps parsed', () => {
  it('answers each set from its own policies when the sets take turns', () => {
    // Cedar keeps eight parsed sets; twelve sets taking turns force each one out and back in.
    const sets = Array.from({ length: 12 }, (_, index) => [
      doc(`permit_read_${index}`, policies.permitRead.text),
      ...(index % 2 === 0 ? [] : [doc(`forbid_all_${index}`, 'forbid (principal, action, resource);')]),
    ]);
    for (let round = 0; round < 3; round += 1) {
      sets.forEach((set, index) => {
        const decision = authorize(read(STEP), set, schema());
        expect(decision.decision).toBe(index % 2 === 0 ? 'allow' : 'deny');
        expect(decision.determiningPolicies).toEqual([
          index % 2 === 0 ? `permit_read_${index}` : `forbid_all_${index}`,
        ]);
      });
    }
  });

  it('keeps answering after a set that does not parse', () => {
    const good = [policies.permitRead];
    expect(authorize(read(STEP), good, schema()).decision).toBe('allow');
    expectErrorDeny(authorize(read(STEP), [doc('broken', 'permit (principal, action')], schema()), 'broken');
    expect(authorize(read(STEP), good, schema()).decision).toBe('allow');
    expect(
      authorize(read(STEP), [doc('fine', policies.permitRead.text)], schema()).determiningPolicies,
    ).toEqual(['fine']);
  });
});

describe('authorize with a temporal policy in the set', () => {
  it('decides a single call with an empty history', () => {
    const set = [policies.permitPayStep, policies.forbidSumOver50000];
    expect(authorize(pay(STEP, 25_000), set, schema())).toMatchObject({
      decision: 'allow',
      determiningPolicies: ['permit_pay_step'],
    });
  });

  it('denies when a document of the set holds more than one statement', () => {
    const two = doc('two', `${policies.permitRead.text}\n${policies.forbidUsd.text}`);
    expectErrorDeny(
      authorize(read(STEP), [two, policies.forbidThirdPay], schema()),
      'exactly one policy statement',
    );
  });

  it('denies when a policy reads a tag in a way the local form cannot express', () => {
    const dynamic = doc(
      'dynamic_tag_key',
      'permit (principal, action, resource) when { principal.hasTag(context.input.account) };',
    );
    expectErrorDeny(
      authorize(read(STEP), [dynamic, policies.forbidThirdPay], schema()),
      'can be evaluated locally',
    );
  });
});
