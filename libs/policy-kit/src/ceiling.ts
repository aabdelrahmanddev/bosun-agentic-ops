import { eventSchema } from './dialect.ts';
import { getEngines } from './engines.ts';
import { describeError, PolicyKitError } from './errors.ts';
import { openCedarDecider } from './evaluate.ts';
import type { FieldSpec, FieldType, GatewaySchema } from './schema.ts';
import type { AuthorizationRequest, Decision, InputValue, PolicyDoc, PolicySet, Principal } from './types.ts';

/**
 * A bounded check that one policy set permits nothing another set denies. It is NOT a proof.
 *
 * The design (§6.6, TD-24) calls for a proof over every possible input with Cedar's symbolic compiler. That
 * job is not built (D-010, docs/BLOCKED.md B-04). What stands in for it here evaluates both sets on a finite,
 * deterministic grid of requests and reports every request the candidate allows and the ceiling denies. A
 * counterexample is real: it is a concrete call. The absence of one says only that no probe of the grid is
 * a counterexample, which is why a policy checked this way is labelled "analysed" and never "proven".
 */

export interface ProbeSpec {
  /** The gateway ARN the policies are rendered for. */
  readonly resource: string;
  /** The callers to probe as: one per lane, and callers outside every lane. */
  readonly principals: readonly Principal[];
  /** Refuse to build a grid larger than this. Default 250,000. */
  readonly maxProbes?: number;
  /** How many counterexamples to return in full; all of them are counted. Default 10. */
  readonly maxCounterexamples?: number;
}

export interface Counterexample {
  readonly request: AuthorizationRequest;
  readonly candidate: Decision;
  readonly ceiling: Decision;
}

export interface CeilingCheck {
  /** Always `false`: the result of this function must never be presented as a proof. */
  readonly proven: false;
  /** True when the check ran and no probe was a counterexample or raised an evaluation error. */
  readonly within: boolean;
  /** How many requests were evaluated. Zero when the check could not run (`unsupported` says why). */
  readonly probesEvaluated: number;
  /** How many probes the candidate allows and the ceiling denies. */
  readonly counterexampleCount: number;
  /** The first counterexamples, in grid order: smallest values first. */
  readonly counterexamples: readonly Counterexample[];
  /**
   * Probes on which a candidate policy raised an evaluation error. They fail the check: Cedar skips an
   * errored policy, so an erroring `forbid` may protect nothing in the policy engine.
   */
  readonly candidateErrors: readonly Counterexample[];
  /** Policies the check cannot handle (`*`: a set that does not load). Any entry means the check did not run. */
  readonly unsupported: readonly { readonly policyId: string; readonly reason: string }[];
  /**
   * Temporal `forbid` policies of the candidate that were left out. A forbid can only take permissions
   * away, so leaving it out makes the candidate look more permissive, never less.
   */
  readonly ignoredTemporalForbids: readonly string[];
}

const DEFAULT_MAX_PROBES = 250_000;
const DEFAULT_MAX_COUNTEREXAMPLES = 10;

/** A value no enumeration contains, to probe what a policy does with an argument outside its enumeration. */
export const OUT_OF_ENUM = 'PROBE_NOT_IN_ENUM';
const FREE_TEXT = 'probe';
const ABSENT = Symbol('absent');

/** Integer literals in policy code, skipping comments, string literals and window lengths such as `24h`. */
const NUMBER_TOKEN = /\/\/[^\n]*|"(?:[^"\\]|\\.)*"|(?<![\w.])(?<literal>\d+)(?![\w.])/g;

function integerLiterals(sets: readonly PolicySet[]): number[] {
  const literals = new Set<number>();
  for (const policy of sets.flat()) {
    for (const match of policy.text.matchAll(NUMBER_TOKEN)) {
      const literal = match.groups?.literal;
      if (literal === undefined) continue;
      const value = Number(literal);
      if (Number.isSafeInteger(value)) literals.add(value);
    }
  }
  return [...literals];
}

/**
 * The integers every `Long` argument is probed with:
 * - each literal of either set, and the integers just below and above it (where `<` and `<=` differ);
 * - 0, 1 and -1, and the largest magnitudes a JSON number carries exactly (overflow in policy arithmetic);
 * - for each literal `m` from 2 to 100, which may be the denominator of a ratio rule such as "within 10 %"
 *   written `(a - b) * 10 <= b`: the base `1000 * m`, the base plus and minus `1000`, and their neighbours,
 *   so that a pair of arguments has probes on both sides of the ratio.
 */
function longCandidates(literals: readonly number[]): number[] {
  const values = new Set<number>([0, 1, -1, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]);
  for (const literal of literals) {
    for (const value of [literal - 1, literal, literal + 1]) values.add(value);
    if (literal >= 2 && literal <= 100) {
      const base = 1000 * literal;
      for (const centre of [base - 1000, base, base + 1000]) {
        for (const value of [centre - 1, centre, centre + 1]) values.add(value);
      }
    }
  }
  return [...values].filter(Number.isSafeInteger).sort((a, b) => a - b);
}

function fieldCandidates(type: FieldType, longs: readonly number[]): InputValue[] {
  switch (type.kind) {
    case 'long':
      return [...longs];
    case 'boolean':
      return [false, true];
    case 'string':
      // Free text is held at one value: a rule that depends on free text is not exercised by the grid.
      return type.enum === undefined ? [FREE_TEXT] : [...type.enum, OUT_OF_ENUM];
    case 'set': {
      const [element] = fieldCandidates(type.element, longs);
      return element === undefined ? [[]] : [[], [element]];
    }
    case 'record':
      // Nested arguments are not varied; only the top-level fields of a tool span the grid.
      return [firstRecord(type.fields, longs)];
  }
}

function firstRecord(
  fields: readonly FieldSpec[],
  longs: readonly number[],
): { [field: string]: InputValue } {
  const record: { [field: string]: InputValue } = {};
  for (const field of fields) {
    const [value] = fieldCandidates(field.type, longs);
    if (field.required && value !== undefined) record[field.name] = value;
  }
  return record;
}

interface Axis {
  readonly field: string;
  readonly values: readonly (InputValue | typeof ABSENT)[];
}

function axesOf(fields: readonly FieldSpec[], longs: readonly number[]): Axis[] {
  return fields.map((field) => {
    const values = fieldCandidates(field.type, longs);
    return { field: field.name, values: field.required ? values : [...values, ABSENT] };
  });
}

/** Every combination of the axes, the last field varying fastest, so the order is stable and ascending. */
function* combinations(axes: readonly Axis[]): Generator<Record<string, InputValue>> {
  const positions = axes.map(() => 0);
  for (;;) {
    const input: Record<string, InputValue> = {};
    axes.forEach((axis, index) => {
      const value = axis.values[positions[index] ?? 0];
      if (value !== undefined && value !== ABSENT) input[axis.field] = value;
    });
    yield input;
    let index = axes.length - 1;
    for (; index >= 0; index -= 1) {
      const next = (positions[index] ?? 0) + 1;
      if (next < (axes[index]?.values.length ?? 0)) {
        positions[index] = next;
        break;
      }
      positions[index] = 0;
    }
    if (index < 0) return;
  }
}

/**
 * Builds the probe grid: every tool of the schema, as every principal of the spec, with every combination
 * of candidate values for the tool's top-level arguments. The grid depends only on its inputs, so two runs
 * over the same sets evaluate the same requests in the same order.
 */
export function buildProbes(
  sets: readonly PolicySet[],
  schema: GatewaySchema,
  spec: ProbeSpec,
): AuthorizationRequest[] {
  const longs = longCandidates(integerLiterals(sets));
  const plan = schema.tools.map((tool) => ({ tool, axes: axesOf(tool.fields, longs) }));
  const size = plan.reduce(
    (total, { axes }) => total + spec.principals.length * axes.reduce((n, axis) => n * axis.values.length, 1),
    0,
  );
  const limit = spec.maxProbes ?? DEFAULT_MAX_PROBES;
  if (size > limit) {
    throw new PolicyKitError(
      'probe_grid_too_large',
      `the probe grid has ${size} requests and the limit is ${limit}; a truncated grid would hide what it skipped`,
    );
  }
  const probes: AuthorizationRequest[] = [];
  for (const { tool, axes } of plan) {
    for (const principal of spec.principals) {
      for (const input of combinations(axes)) {
        probes.push({ principal, action: tool.name, resource: spec.resource, input });
      }
    }
  }
  return probes;
}

function effectOf(policy: PolicyDoc, schema: GatewaySchema): 'permit' | 'forbid' {
  const { cedar, dogwood } = getEngines();
  // The official frontend lowers the policy to Cedar, and Cedar reports the effect; no parsing of our own.
  const lowered = dogwood.lower(policy.text, schema.text, eventSchema('eventResource', 'principal'));
  const parsed = cedar.policyToJson(lowered.cedar_policies);
  if (parsed.type === 'failure') throw new Error(parsed.errors.map((error) => error.message).join('; '));
  return parsed.json.effect;
}

function notRun(
  unsupported: CeilingCheck['unsupported'],
  ignoredTemporalForbids: readonly string[],
): CeilingCheck {
  return {
    proven: false,
    within: false,
    probesEvaluated: 0,
    counterexampleCount: 0,
    counterexamples: [],
    candidateErrors: [],
    unsupported,
    ignoredTemporalForbids,
  };
}

/**
 * Bounded check that `candidate` allows nothing `ceiling` denies. See the note at the top of this file for
 * what it does and does not establish.
 *
 * Pass the candidate WITHOUT the platform's baseline `forbid` policies. They win at run time whatever the
 * tenant's set says, so with them in the candidate a permit beyond the ceiling would be hidden, and the
 * ceiling would no longer be an independent bound.
 *
 * Both sets are compared call by call, so temporal policies are handled conservatively: a temporal `forbid`
 * in the candidate is left out, a temporal `permit` in the candidate or any temporal policy in the ceiling
 * makes the check refuse to run.
 */
export function checkWithinCeiling(
  candidate: PolicySet,
  ceiling: PolicySet,
  schema: GatewaySchema,
  probes: ProbeSpec,
): CeilingCheck {
  const unsupported: { policyId: string; reason: string }[] = [];
  const ignoredTemporalForbids: string[] = [];
  for (const policy of ceiling) {
    if (policy.language === 'dogwood') {
      unsupported.push({ policyId: policy.id, reason: 'a ceiling policy must be plain Cedar' });
    }
  }
  const perCall: PolicyDoc[] = [];
  for (const policy of candidate) {
    if (policy.language === 'cedar') {
      perCall.push(policy);
      continue;
    }
    try {
      if (effectOf(policy, schema) === 'forbid') ignoredTemporalForbids.push(policy.id);
      else
        unsupported.push({ policyId: policy.id, reason: 'a temporal permit cannot be bounded call by call' });
    } catch (thrown) {
      unsupported.push({ policyId: policy.id, reason: describeError(thrown) });
    }
  }
  if (unsupported.length > 0) return notRun(unsupported, ignoredTemporalForbids);

  const grid = buildProbes([candidate, ceiling], schema, probes);
  let decideCandidate: (request: AuthorizationRequest) => Decision;
  let decideCeiling: (request: AuthorizationRequest) => Decision;
  try {
    decideCandidate = openCedarDecider(perCall, schema);
    decideCeiling = openCedarDecider(ceiling, schema);
  } catch (thrown) {
    return notRun([{ policyId: '*', reason: describeError(thrown) }], ignoredTemporalForbids);
  }
  const keep = probes.maxCounterexamples ?? DEFAULT_MAX_COUNTEREXAMPLES;
  const counterexamples: Counterexample[] = [];
  const candidateErrors: Counterexample[] = [];
  let counterexampleCount = 0;
  let candidateErrorCount = 0;
  for (const request of grid) {
    const candidateDecision = decideCandidate(request);
    if (candidateDecision.reason === 'error') {
      candidateErrorCount += 1;
      if (candidateErrors.length < keep) {
        candidateErrors.push({ request, candidate: candidateDecision, ceiling: decideCeiling(request) });
      }
      continue;
    }
    // What the candidate denies cannot exceed any ceiling, so the ceiling is asked only about allows.
    if (candidateDecision.decision === 'deny') continue;
    const ceilingDecision = decideCeiling(request);
    if (ceilingDecision.decision === 'allow') continue;
    counterexampleCount += 1;
    if (counterexamples.length < keep) {
      counterexamples.push({ request, candidate: candidateDecision, ceiling: ceilingDecision });
    }
  }
  return {
    proven: false,
    within: counterexampleCount === 0 && candidateErrorCount === 0,
    probesEvaluated: grid.length,
    counterexampleCount,
    counterexamples,
    candidateErrors,
    unsupported,
    ignoredTemporalForbids,
  };
}

/**
 * Bounded check that a policy set has a stated property. The property is a `forbid` policy written
 * separately from the policy it describes (§6.6: checking a policy against itself proves nothing). The set
 * has the property when it allows no request the property forbids, which is the ceiling check against
 * "everything except what the property forbids". The same limits apply: a grid, not a proof.
 *
 * Unlike the ceiling check, pass the set as it will be enforced, baseline included: the property is a claim
 * about what can happen at run time.
 */
export function checkProperty(
  candidate: PolicySet,
  property: PolicyDoc,
  schema: GatewaySchema,
  probes: ProbeSpec,
): CeilingCheck {
  try {
    if (property.language !== 'cedar' || effectOf(property, schema) !== 'forbid') {
      return notRun(
        [{ policyId: property.id, reason: 'a property must be a plain Cedar forbid policy' }],
        [],
      );
    }
  } catch (thrown) {
    return notRun([{ policyId: property.id, reason: describeError(thrown) }], []);
  }
  const everythingElse: PolicyDoc = {
    id: 'policy-kit.everything-the-property-does-not-forbid',
    language: 'cedar',
    text: 'permit (principal, action, resource);',
    kind: 'ceiling',
    label: 'tested',
  };
  return checkWithinCeiling(candidate, [everythingElse, property], schema, probes);
}
