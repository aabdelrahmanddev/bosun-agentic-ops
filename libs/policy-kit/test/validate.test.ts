import { beforeAll, describe, expect, it } from 'vitest';
import { ENGINE_LIMITS, type Finding, init, validatePolicySet } from '../src/index.ts';
import { doc, GATEWAY, policies, schema } from './fixtures.ts';

beforeAll(init);

const PAY = 'AgentCore::Action::"ledger___pay"';
const RESOURCE = `AgentCore::Gateway::"${GATEWAY}"`;

function errors(findings: readonly Finding[]): Finding[] {
  return findings.filter((finding) => finding.severity === 'error');
}

describe('validatePolicySet', () => {
  it('finds nothing in well-formed Cedar and Dogwood policies', () => {
    expect(validatePolicySet(Object.values(policies), schema())).toEqual([]);
  });

  it('reports a Cedar type error with the policy id', () => {
    const findings = validatePolicySet(
      [
        doc(
          'reads_unknown_field',
          `permit (principal, action == ${PAY}, resource) when { context.input.amount > 1 };`,
        ),
      ],
      schema(),
    );
    expect(errors(findings)).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      severity: 'error',
      policyId: 'reads_unknown_field',
      source: 'cedar',
    });
    expect(findings[0]?.message).toContain('amount');
  });

  it('reports a temporal predicate on a field the event does not have', () => {
    const findings = validatePolicySet(
      [
        doc(
          'unknown_event_field',
          `forbid (principal, action == ${PAY}, resource)
           when temporal { formerly within 1h ${PAY}::request{ input.nope: "x" } };`,
          'dogwood',
        ),
      ],
      schema(),
    );
    expect(errors(findings)).toHaveLength(1);
    expect(findings[0]).toMatchObject({ policyId: 'unknown_event_field', source: 'dogwood' });
    expect(findings[0]?.message).toContain('nope');
  });

  it('reports the evaluator message for syntax that does not exist, such as arithmetic on an aggregate', () => {
    const findings = validatePolicySet(
      [
        doc(
          'sum_plus_argument',
          `forbid (principal, action == ${PAY}, resource)
           when temporal {
             (sum a for (a: Long), (t: Timepoint).
               where (formerly within 1h (${PAY}::response{ input.amountMinor: a } && tp(t))))
             + context.input.amountMinor > 50000
           };`,
          'dogwood',
        ),
      ],
      schema(),
    );
    expect(findings).toEqual([
      {
        severity: 'error',
        policyId: 'sum_plus_argument',
        source: 'dogwood',
        message: 'arithmetic in comparison operands is not yet supported',
      },
    ]);
  });

  it('refuses a template that was not rendered', () => {
    const findings = validatePolicySet(
      [doc('unrendered', `permit (principal, action, resource == AgentCore::Gateway::"{{gatewayArn}}");`)],
      schema(),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ severity: 'error', policyId: 'unrendered', source: 'policy-kit' });
  });

  it('requires exactly one statement per document, in both languages', () => {
    const two = `${policies.permitRead.text}\n${policies.forbidUsd.text}`;
    for (const language of ['cedar', 'dogwood'] as const) {
      const findings = errors(validatePolicySet([doc('two_statements', two, language)], schema()));
      expect(findings).toHaveLength(1);
      expect(findings[0]?.message).toContain('exactly one policy statement');
    }
  });

  it('flags a document whose declared language does not match its text', () => {
    const temporalAsCedar = errors(
      validatePolicySet([doc('temporal_as_cedar', policies.forbidThirdPay.text, 'cedar')], schema()),
    );
    expect(temporalAsCedar.length).toBeGreaterThan(0);
    expect(temporalAsCedar[0]?.source).toBe('cedar');

    const cedarAsDogwood = validatePolicySet(
      [doc('cedar_as_dogwood', policies.forbidUsd.text, 'dogwood')],
      schema(),
    );
    expect(cedarAsDogwood).toEqual([
      {
        severity: 'warning',
        policyId: 'cedar_as_dogwood',
        source: 'policy-kit',
        message: 'declared as dogwood but has no temporal condition; declare it as cedar',
      },
    ]);
  });

  it('reports a policy the local evaluators could not decide', () => {
    const findings = validatePolicySet(
      [
        doc(
          'dynamic_tag_key',
          `permit (principal, action == ${PAY}, resource == ${RESOURCE})
           when { principal.hasTag(context.input.account) };`,
        ),
      ],
      schema(),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      severity: 'error',
      policyId: 'dynamic_tag_key',
      source: 'policy-kit',
    });
    expect(findings[0]?.message).toContain('can be evaluated locally');
  });

  it('enforces the documented limits of a policy engine', () => {
    const duplicate = validatePolicySet([policies.permitRead, policies.permitRead], schema());
    expect(duplicate.map((finding) => finding.message)).toContain(
      'this policy id is used more than once in the set',
    );

    const padding = `// ${'x'.repeat(ENGINE_LIMITS.policyBytes)}\n`;
    const oversize = validatePolicySet([doc('oversize', padding + policies.permitRead.text)], schema());
    expect(oversize).toHaveLength(1);
    expect(oversize[0]?.message).toContain('bytes');

    const manyTemporal = Array.from({ length: ENGINE_LIMITS.temporalPolicies + 1 }, (_, index) =>
      doc(`temporal_${index}`, policies.forbidThirdPay.text, 'dogwood'),
    );
    expect(validatePolicySet(manyTemporal, schema())).toEqual([
      {
        severity: 'error',
        policyId: '*',
        source: 'policy-kit',
        message: 'the set has 21 temporal policies; an engine holds 20',
      },
    ]);
  });
});
