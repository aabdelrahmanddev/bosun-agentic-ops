import type { Diagnostic } from '@aws/dogwood-wasm';
import type { DetailedError } from '@cedar-policy/cedar-wasm/nodejs';
import { eventSchema, localPrincipalDeclaration, toLocalForm } from './dialect.ts';
import { type Engines, getEngines } from './engines.ts';
import { describeError } from './errors.ts';
import { type GatewaySchema, renderSchemaText } from './schema.ts';
import { hasPlaceholder } from './template.ts';
import type { Finding, PolicyDoc, PolicySet } from './types.ts';

/**
 * Limits of a policy engine in Policy in AgentCore (docs/reference/aws-interfaces.md, checked 2026-12-13).
 * The limit of three temporal operators per policy is not checked: the documentation does not say which
 * constructs count as an operator.
 */
export const ENGINE_LIMITS = {
  policyBytes: 10_240,
  policies: 1_000,
  temporalPolicies: 20,
} as const;

type Report = (severity: Finding['severity'], source: Finding['source'], message: string) => void;

function cedarMessage(error: DetailedError): string {
  return error.help === null ? error.message : `${error.message} (${error.help})`;
}

function dogwoodMessage(diagnostic: Diagnostic): string {
  return diagnostic.help === undefined ? diagnostic.message : `${diagnostic.message} (${diagnostic.help})`;
}

/** Plain Cedar: one statement, strict validation against the gateway schema. */
function checkWithCedar(engines: Engines, policy: PolicyDoc, schema: GatewaySchema, report: Report): void {
  const parts = engines.cedar.policySetTextToParts(policy.text);
  if (parts.type === 'failure') {
    for (const error of parts.errors) report('error', 'cedar', cedarMessage(error));
    return;
  }
  if (parts.policies.length !== 1 || parts.policy_templates.length !== 0) {
    report('error', 'cedar', 'a policy document must hold exactly one policy statement and no template');
    return;
  }
  const answer = engines.cedar.validate({
    schema: schema.text,
    policies: { staticPolicies: { [policy.id]: policy.text } },
    validationSettings: { mode: 'strict' },
  });
  if (answer.type === 'failure') {
    for (const error of answer.errors) report('error', 'cedar', cedarMessage(error));
    return;
  }
  for (const { error } of answer.validationErrors) report('error', 'cedar', cedarMessage(error));
  for (const { error } of answer.validationWarnings) report('warning', 'cedar', cedarMessage(error));
  for (const warning of answer.otherWarnings) report('warning', 'cedar', cedarMessage(warning));
}

/** Dogwood: one statement, lowered and type-checked against the gateway schema and the event schema. */
function checkWithDogwood(
  engines: Engines,
  text: string,
  schemaText: string,
  events: string,
  prefix: string,
  report: Report,
): boolean {
  try {
    const parsed = engines.dogwood.checkParse(text, events);
    if (parsed.policy_count !== 1) {
      report('error', 'dogwood', `${prefix}a policy document must hold exactly one policy statement`);
      return false;
    }
    const result = engines.dogwood.validate(text, schemaText, events);
    for (const error of result.errors) report('error', 'dogwood', prefix + dogwoodMessage(error));
    for (const warning of result.warnings) report('warning', 'dogwood', prefix + dogwoodMessage(warning));
    return parsed.policies.some((summary) => summary.uses_temporal);
  } catch (thrown) {
    // The Dogwood frontend throws on a parse or lowering failure and returns type findings in the report.
    report('error', 'dogwood', prefix + describeError(thrown));
    return false;
  }
}

/**
 * Checks every policy of a set against the gateway schema and returns what was found. An empty result
 * means: each document is one statement, type-checks in the form the policy engine receives, can be
 * evaluated by the local evaluators, and the set is inside the engine's documented limits.
 *
 * It does not include the create-time analysis of Policy in AgentCore (overly permissive, overly
 * restrictive, ineffective policies); that runs only in the service.
 */
export function validatePolicySet(policies: PolicySet, schema: GatewaySchema): Finding[] {
  const engines = getEngines();
  const findings: Finding[] = [];
  const seen = new Set<string>();
  let temporalPolicies = 0;

  for (const policy of policies) {
    const report: Report = (severity, source, message) =>
      findings.push({ severity, policyId: policy.id, message, source });

    if (seen.has(policy.id))
      report('error', 'policy-kit', 'this policy id is used more than once in the set');
    seen.add(policy.id);

    if (hasPlaceholder(policy.text)) {
      // Cedar would accept the placeholder as part of a string, and the policy would then never match.
      report('error', 'policy-kit', 'the text still contains a "{{placeholder}}"; render the template first');
      continue;
    }
    const bytes = new TextEncoder().encode(policy.text).length;
    if (bytes > ENGINE_LIMITS.policyBytes) {
      report(
        'error',
        'policy-kit',
        `the policy is ${bytes} bytes; an engine accepts ${ENGINE_LIMITS.policyBytes}`,
      );
    }

    if (policy.language === 'cedar') {
      checkWithCedar(engines, policy, schema, report);
    } else {
      const temporal = checkWithDogwood(
        engines,
        policy.text,
        schema.text,
        eventSchema('eventResource', 'principal'),
        '',
        report,
      );
      if (temporal) temporalPolicies += 1;
      else if (!findings.some((finding) => finding.policyId === policy.id && finding.severity === 'error')) {
        report(
          'warning',
          'policy-kit',
          'declared as dogwood but has no temporal condition; declare it as cedar',
        );
      }
    }

    // Any policy can end up in a set with a temporal one, and such a set is evaluated in the local form.
    // Checking that form here means "validates" also says "the local evaluators can decide it". A policy
    // that already failed would only repeat its errors.
    if (findings.some((finding) => finding.policyId === policy.id && finding.severity === 'error')) continue;
    try {
      const local = toLocalForm(policy.text);
      checkWithDogwood(
        engines,
        local.text,
        renderSchemaText(schema.tools, localPrincipalDeclaration(local.tagKeys)),
        eventSchema('callerResource', 'principal'),
        'local evaluation form: ',
        report,
      );
    } catch (thrown) {
      report('error', 'policy-kit', describeError(thrown));
    }
  }

  const reportSet = (message: string): void => {
    findings.push({ severity: 'error', policyId: '*', message, source: 'policy-kit' });
  };
  if (policies.length > ENGINE_LIMITS.policies) {
    reportSet(`the set has ${policies.length} policies; an engine holds ${ENGINE_LIMITS.policies}`);
  }
  if (temporalPolicies > ENGINE_LIMITS.temporalPolicies) {
    reportSet(
      `the set has ${temporalPolicies} temporal policies; an engine holds ${ENGINE_LIMITS.temporalPolicies}`,
    );
  }
  return findings;
}
