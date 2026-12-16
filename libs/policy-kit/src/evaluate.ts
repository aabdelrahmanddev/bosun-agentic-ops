import type { EventInput } from '@aws/dogwood-wasm';
import type { CheckParseAnswer } from '@cedar-policy/cedar-wasm/nodejs';
import { eventSchema, localPrincipalDeclaration, toLocalForm } from './dialect.ts';
import { type Engines, getEngines } from './engines.ts';
import { describeError, PolicyKitError } from './errors.ts';
import {
  ACTION_TYPE,
  type GatewaySchema,
  PRINCIPAL_TYPE,
  RESOURCE_TYPE,
  renderSchemaText,
} from './schema.ts';
import type {
  AuthorizationRequest,
  CallOutcome,
  Decision,
  EvaluationOptions,
  InputValue,
  PolicySet,
  ReplayChange,
  ReplayDiff,
  SessionCall,
  SessionReplay,
} from './types.ts';

/**
 * Evaluation of policy sets with the two official evaluators.
 *
 * A set without a temporal policy is decided by Cedar, call by call, with the principal's claims as real
 * entity tags. A set with at least one temporal policy is decided by the Dogwood authorizer, which keeps the
 * session's history; such a set is first rewritten into the local form (`dialect.ts`).
 *
 * One rule is stricter than Cedar's own: Cedar skips a policy whose condition errors and decides from the
 * rest, so an errored `forbid` lets a `permit` through. Here any evaluation error is a deny. Whether Policy
 * in AgentCore does the same is not documented, so pack policies are also written so that they cannot error.
 */

/** A plain JSON value. Assignable to both evaluators' value types, which a readonly `InputValue` is not. */
type JsonValue = string | number | boolean | JsonValue[] | { [key: string]: JsonValue };

function allow(determiningPolicies: readonly string[]): Decision {
  return { decision: 'allow', reason: 'permit', determiningPolicies, errors: [] };
}

function deny(determiningPolicies: readonly string[]): Decision {
  return {
    decision: 'deny',
    reason: determiningPolicies.length > 0 ? 'forbid' : 'default_deny',
    determiningPolicies,
    errors: [],
  };
}

function denyOnError(errors: readonly string[]): Decision {
  return { decision: 'deny', reason: 'error', determiningPolicies: [], errors };
}

/**
 * Copies a tool argument into plain JSON, refusing what neither evaluator can represent faithfully. Keys
 * that start with `__` are refused because both evaluators read `__entity`, `__extn` and `__decimal` as
 * escapes, and a tool argument must never be able to smuggle an entity reference into the context.
 */
function toJsonValue(value: InputValue, path: string): JsonValue {
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`${path}: ${String(value)} is not an integer a policy can compare exactly`);
    }
    return value;
  }
  if (isList(value)) return value.map((item, index) => toJsonValue(item, `${path}[${index}]`));
  return toJsonRecord(value, path);
}

/** `Array.isArray` alone does not narrow a readonly array out of a union. */
function isList(value: InputValue): value is readonly InputValue[] {
  return Array.isArray(value);
}

function toJsonRecord(
  record: Readonly<Record<string, InputValue>>,
  path: string,
): { [key: string]: JsonValue } {
  const copy: { [key: string]: JsonValue } = {};
  for (const [key, value] of Object.entries(record)) {
    if (key.startsWith('__')) throw new Error(`${path}.${key}: argument names may not start with "__"`);
    copy[key] = toJsonValue(value, `${path}.${key}`);
  }
  return copy;
}

interface Evaluator {
  decide(call: SessionCall): Decision;
  /** Tells the evaluator that an allowed call completed, so later temporal conditions can see it. May throw. */
  recordResponse(call: SessionCall): void;
  close(): void;
}

function requireUniqueIds(policies: PolicySet): void {
  const seen = new Set<string>();
  for (const policy of policies) {
    if (seen.has(policy.id)) throw new PolicyKitError('policy_set', `policy id "${policy.id}" is used twice`);
    seen.add(policy.id);
  }
}

/**
 * Cedar parses a schema or a policy set once into a named slot inside its module and answers later calls
 * from the slot, which is some twenty times faster than parsing on every call. The module has no call to
 * release a slot, so a fixed number of slot names is reused: registering under a name replaces what the
 * name held (a kit test pins that behaviour). A holder must therefore ask for its slot before every call;
 * if another set has taken it over, the text is registered again.
 */
class SlotCache {
  readonly #kind: string;
  readonly #capacity: number;
  /** Text to slot name, least recently used first. */
  readonly #slots = new Map<string, string>();
  readonly #free: string[] = [];
  /** The text asked for last and its slot: the probe grid asks for the same set thousands of times in a row. */
  #latest: { readonly text: string; readonly name: string } | undefined;

  constructor(kind: string, capacity: number) {
    this.#kind = kind;
    this.#capacity = capacity;
  }

  acquire(text: string, register: (name: string) => CheckParseAnswer): string {
    if (this.#latest?.text === text) return this.#latest.name;
    const held = this.#slots.get(text);
    if (held !== undefined) {
      this.#slots.delete(text);
      this.#slots.set(text, held);
      this.#latest = { text, name: held };
      return held;
    }
    this.#latest = undefined;
    const name = this.#free.pop() ?? this.#nextName();
    const answer = register(name);
    if (answer.type === 'failure') {
      // The slot keeps whatever it held before; no text claims it any more, so it can be handed out again.
      this.#free.push(name);
      throw new PolicyKitError('policy_set', answer.errors.map((error) => error.message).join('; '));
    }
    this.#slots.set(text, name);
    this.#latest = { text, name };
    return name;
  }

  #nextName(): string {
    const oldest = this.#slots.entries().next();
    if (this.#slots.size < this.#capacity || oldest.done === true) return `${this.#kind}-${this.#slots.size}`;
    const [text, name] = oldest.value;
    this.#slots.delete(text);
    return name;
  }
}

const schemaSlots = new SlotCache('schema', 4);
const policySetSlots = new SlotCache('policies', 8);

class CedarEvaluator implements Evaluator {
  readonly #engines: Engines;
  readonly #schemaText: string;
  readonly #policies: Record<string, string>;
  /** The set as one string: the key under which its slot is found again. */
  readonly #policiesKey: string;

  constructor(engines: Engines, policies: PolicySet, schema: GatewaySchema) {
    this.#engines = engines;
    this.#schemaText = schema.text;
    this.#policies = Object.fromEntries(policies.map((policy) => [policy.id, policy.text]));
    this.#policiesKey = JSON.stringify(this.#policies);
    // Registered here as well as before each call, so that a set that does not parse fails when it is opened.
    this.#slots();
  }

  #slots(): { readonly preparsedSchemaName: string; readonly preparsedPolicySetId: string } {
    const { cedar } = this.#engines;
    return {
      preparsedSchemaName: schemaSlots.acquire(this.#schemaText, (name) =>
        cedar.preparseSchema(name, this.#schemaText),
      ),
      preparsedPolicySetId: policySetSlots.acquire(this.#policiesKey, (name) =>
        cedar.preparsePolicySet(name, { staticPolicies: this.#policies }),
      ),
    };
  }

  decide(call: SessionCall): Decision {
    const principal = { type: PRINCIPAL_TYPE, id: call.principal.id };
    const resource = { type: RESOURCE_TYPE, id: call.resource };
    const answer = this.#engines.cedar.statefulIsAuthorized({
      ...this.#slots(),
      principal,
      action: { type: ACTION_TYPE, id: call.action },
      resource,
      context: { input: toJsonRecord(call.input, 'input') },
      // The request is checked against the schema first: an unknown tool, a missing argument or a wrong
      // type is an error, and so a deny, instead of a policy quietly not matching.
      validateRequest: true,
      entities: [
        { uid: principal, attrs: {}, parents: [], tags: { ...call.principal.tags } },
        { uid: resource, attrs: {}, parents: [] },
      ],
    });
    if (answer.type === 'failure') return denyOnError(answer.errors.map((error) => error.message));
    const { decision, diagnostics } = answer.response;
    if (diagnostics.errors.length > 0) {
      return denyOnError(diagnostics.errors.map(({ policyId, error }) => `${policyId}: ${error.message}`));
    }
    const determining = [...diagnostics.reason].sort();
    return decision === 'allow' ? allow(determining) : deny(determining);
  }

  recordResponse(): void {
    // Plain Cedar decides each call by itself; there is no history to add to.
  }

  close(): void {
    // The slots stay with the cache, which bounds them.
  }
}

class DogwoodEvaluator implements Evaluator {
  readonly #policyIds: readonly string[];
  readonly #tagKeys: readonly string[];
  readonly #authorizer: InstanceType<Engines['dogwood']['DogwoodAuthorizer']>;

  constructor(engines: Engines, policies: PolicySet, schema: GatewaySchema, options: EvaluationOptions) {
    const events = eventSchema('callerResource', options.history ?? 'principal');
    const tagKeys = new Set<string>();
    const texts = policies.map((policy) => {
      const local = toLocalForm(policy.text);
      // Determining rules come back as positions in the source, so each document must be exactly one rule.
      if (engines.dogwood.checkParse(local.text, events).policy_count !== 1) {
        throw new PolicyKitError(
          'policy_set',
          `policy "${policy.id}" must hold exactly one policy statement`,
        );
      }
      for (const key of local.tagKeys) tagKeys.add(key);
      return local.text;
    });
    this.#policyIds = policies.map((policy) => policy.id);
    this.#tagKeys = [...tagKeys].sort();
    this.#authorizer = new engines.dogwood.DogwoodAuthorizer(
      texts.join('\n'),
      renderSchemaText(schema.tools, localPrincipalDeclaration(this.#tagKeys)),
      events,
    );
  }

  #event(call: SessionCall, kind: 'request' | 'response', timestamp: number): EventInput {
    const input = toJsonRecord(call.input, 'input');
    const principal = { type: PRINCIPAL_TYPE, id: call.principal.id };
    const attrs: Record<string, string> = {};
    for (const key of this.#tagKeys) {
      const value = call.principal.tags[key];
      if (value !== undefined) attrs[key] = value;
    }
    const event: EventInput = {
      action: `${ACTION_TYPE}::${call.action}`,
      kind,
      timestamp,
      principal,
      resource: { type: RESOURCE_TYPE, id: call.resource },
      logged: { input },
      entities: [{ ...principal, attrs }],
    };
    return kind === 'request' ? { ...event, context: { input } } : event;
  }

  decide(call: SessionCall): Decision {
    const answer = this.#authorizer.isAuthorized(this.#event(call, 'request', call.at));
    if (answer === undefined) return denyOnError(['the evaluator returned no decision for a request']);
    if (answer.errors.length > 0) return denyOnError(answer.errors);
    const determining = answer.determining_rules
      .map((rule) => this.#policyIds[rule] ?? `rule#${rule}`)
      .sort();
    return answer.allowed ? allow(determining) : deny(determining);
  }

  recordResponse(call: SessionCall): void {
    if (call.respondedAt === undefined) return;
    this.#authorizer.isAuthorized(this.#event(call, 'response', call.respondedAt));
  }

  close(): void {
    // The authorizer owns memory on the WebAssembly heap that garbage collection does not reclaim.
    this.#authorizer.free();
  }
}

function openEvaluator(policies: PolicySet, schema: GatewaySchema, options: EvaluationOptions): Evaluator {
  const engines = getEngines();
  requireUniqueIds(policies);
  return policies.some((policy) => policy.language === 'dogwood')
    ? new DogwoodEvaluator(engines, policies, schema, options)
    : new CedarEvaluator(engines, policies, schema);
}

/**
 * A decision function over a plain Cedar set, for callers that ask one set many times (the probe grid).
 * Throws if the set cannot be loaded; the function it returns never throws.
 */
export function openCedarDecider(
  policies: PolicySet,
  schema: GatewaySchema,
): (request: AuthorizationRequest) => Decision {
  requireUniqueIds(policies);
  const evaluator = new CedarEvaluator(getEngines(), policies, schema);
  return (request) => decideSafely(evaluator, { ...request, at: 0 });
}

function decideSafely(evaluator: Evaluator, call: SessionCall): Decision {
  try {
    return evaluator.decide(call);
  } catch (thrown) {
    return denyOnError([describeError(thrown)]);
  }
}

function evaluateSession(
  calls: readonly SessionCall[],
  policies: PolicySet,
  schema: GatewaySchema,
  options: EvaluationOptions,
): Decision[] {
  let evaluator: Evaluator;
  try {
    evaluator = openEvaluator(policies, schema, options);
  } catch (thrown) {
    // A set that cannot be loaded decides nothing, so every call is denied with the reason.
    const failure = denyOnError([describeError(thrown)]);
    return calls.map(() => failure);
  }
  try {
    const decisions: Decision[] = [];
    // Allowed calls whose response has not been fed yet. Calls may overlap, and the evaluator needs events
    // in time order, so a response is fed just before the first later request that is not older than it.
    let awaitingResponse: SessionCall[] = [];
    let latest = Number.NEGATIVE_INFINITY;
    // Set when a response could not be recorded. Sums and counts over the history would then be too low,
    // so from that point nothing is allowed.
    let historyGap: string | undefined;
    const recordResponse = (call: SessionCall): void => {
      try {
        evaluator.recordResponse(call);
      } catch (thrown) {
        historyGap ??= `the session history is incomplete: ${describeError(thrown)}`;
      }
    };
    for (const call of calls) {
      if (!Number.isFinite(call.at) || call.at < latest) {
        decisions.push(
          denyOnError([`call time ${String(call.at)} is missing or earlier than the call before it`]),
        );
        continue;
      }
      latest = call.at;
      const due = awaitingResponse
        .filter((earlier) => (earlier.respondedAt ?? Number.POSITIVE_INFINITY) <= call.at)
        .sort((a, b) => (a.respondedAt ?? 0) - (b.respondedAt ?? 0));
      for (const earlier of due) recordResponse(earlier);
      awaitingResponse = awaitingResponse.filter((earlier) => !due.includes(earlier));

      const decision = historyGap === undefined ? decideSafely(evaluator, call) : denyOnError([historyGap]);
      decisions.push(decision);
      // A denied call never reached the tool, so the response in the recording did not happen under this set.
      if (decision.decision === 'allow' && call.respondedAt !== undefined) {
        if (Number.isFinite(call.respondedAt) && call.respondedAt >= call.at) awaitingResponse.push(call);
        else
          historyGap = `the session history is incomplete: call ${decisions.length - 1} answered before it was made`;
      }
    }
    return decisions;
  } finally {
    evaluator.close();
  }
}

/**
 * Decides one call with no earlier calls in its session. Default deny; a matching `forbid` wins over any
 * `permit`; any evaluator error is a deny whose `errors` say why. Never throws.
 */
export function authorize(
  request: AuthorizationRequest,
  policies: PolicySet,
  schema: GatewaySchema,
  options: EvaluationOptions = {},
): Decision {
  const [decision] = evaluateSession([{ ...request, at: 0 }], policies, schema, options);
  return decision ?? denyOnError(['no decision was produced']);
}

/**
 * Decides the calls of one recorded session in order, as the given set would have. The response of a call
 * is added to the history only if this set allows the call: a call that is denied here never ran, whatever
 * the recording says. A call the recording shows without a response counts as not completed. Never throws.
 */
export function replaySession(
  calls: readonly SessionCall[],
  policies: PolicySet,
  schema: GatewaySchema,
  options: EvaluationOptions = {},
): SessionReplay {
  const outcomes: CallOutcome[] = evaluateSession(calls, policies, schema, options).map(
    (decision, index) => ({
      ...decision,
      index,
    }),
  );
  const firstDenied = outcomes.find((outcome) => outcome.decision === 'deny');
  return { outcomes, firstDenial: firstDenied?.index ?? null };
}

/**
 * The replay difference of TD-24: the calls of a recorded session whose decision changes when the policy set
 * changes from `before` to `after`. Each set is replayed with its own history.
 */
export function replayDiff(
  calls: readonly SessionCall[],
  before: PolicySet,
  after: PolicySet,
  schema: GatewaySchema,
  options: EvaluationOptions = {},
): ReplayDiff {
  const was = evaluateSession(calls, before, schema, options);
  const is = evaluateSession(calls, after, schema, options);
  const changes: ReplayChange[] = [];
  calls.forEach((call, index) => {
    const beforeDecision = was[index];
    const afterDecision = is[index];
    if (beforeDecision === undefined || afterDecision === undefined) return;
    if (beforeDecision.decision === afterDecision.decision) return;
    changes.push({
      index,
      call,
      change: afterDecision.decision === 'deny' ? 'newly_denied' : 'newly_allowed',
      before: beforeDecision,
      after: afterDecision,
    });
  });
  return { evaluated: calls.length, changes };
}
