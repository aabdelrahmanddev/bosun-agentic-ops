/**
 * Types of the kit's public surface. They are defined here, not imported from `@bosun/contracts`, while that
 * package is being written; the names follow it (`cedar` | `dogwood`, the assurance labels) so the two can
 * be reconciled by replacing these with re-exports.
 */

/** `cedar`: conditions on one call. `dogwood`: Cedar plus `when temporal { … }` over the calls of a session. */
export type PolicyLanguage = 'cedar' | 'dogwood';

/**
 * The role a policy plays in a pack or a tenant's set.
 * - `baseline`: platform `forbid` policies no tenant can change.
 * - `permit`: the pack's permits.
 * - `variant`: one option of a selectable limit.
 * - `ceiling`: the most any tenant of the pack may permit; never deployed, only checked against.
 * - `custom`: written by a tenant.
 * - `property`: what a custom policy must guarantee, written separately from it; never deployed.
 */
export type PolicyKind = 'baseline' | 'permit' | 'variant' | 'ceiling' | 'custom' | 'property';

/**
 * How far a policy was checked. `verified` needs Greenlight and `proven_per_call` needs the proof job;
 * neither exists here (docs/BLOCKED.md B-03, B-04), so nothing in this repository may carry them yet.
 */
export type PolicyLabel = 'verified' | 'proven_per_call' | 'analysed' | 'tested';

/** One policy: exactly one `permit` or `forbid` statement. */
export interface PolicyDoc {
  readonly id: string;
  readonly language: PolicyLanguage;
  /** Rendered text: no `{{placeholder}}` left. */
  readonly text: string;
  readonly kind: PolicyKind;
  readonly label: PolicyLabel;
}

export type PolicySet = readonly PolicyDoc[];

/** The caller as the gateway sees it: the JWT `sub` and the JWT claims, which the policy engine exposes as tags. */
export interface Principal {
  readonly id: string;
  readonly tags: Readonly<Record<string, string>>;
}

/** A tool argument. Numbers must be integers: money is minor units and Cedar's `Long` has no fraction. */
export type InputValue =
  string | number | boolean | readonly InputValue[] | { readonly [field: string]: InputValue };

export type ToolInput = Readonly<Record<string, InputValue>>;

/** One tool call as the policy engine receives it. */
export interface AuthorizationRequest {
  readonly principal: Principal;
  /** The gateway tool name, `<target>___<tool>`. */
  readonly action: string;
  /** The gateway ARN. */
  readonly resource: string;
  /** The tool arguments, read by policies as `context.input.<field>`. */
  readonly input: ToolInput;
}

/**
 * Why a decision came out as it did.
 * - `permit`: at least one permit matched and no forbid did.
 * - `forbid`: a forbid matched; it wins over any permit.
 * - `default_deny`: no permit matched.
 * - `error`: the request or a policy could not be evaluated. Always a deny.
 */
export type DecisionReason = 'permit' | 'forbid' | 'default_deny' | 'error';

export interface Decision {
  readonly decision: 'allow' | 'deny';
  readonly reason: DecisionReason;
  /** Ids of the policies that produced the decision: the permits for an allow, the forbids for a deny. */
  readonly determiningPolicies: readonly string[];
  /** Evaluator messages when `reason` is `error`; empty otherwise. */
  readonly errors: readonly string[];
}

/** One call of a recorded session. */
export interface SessionCall extends AuthorizationRequest {
  /** When the gateway received the call, in epoch seconds. Must not decrease along the session. */
  readonly at: number;
  /**
   * When the tool answered successfully, in epoch seconds; absent if it never did. Temporal conditions that
   * look at responses ("calls that completed") need it.
   */
  readonly respondedAt?: number;
}

export interface CallOutcome extends Decision {
  /** Position of the call in the session, from 0. */
  readonly index: number;
}

export interface SessionReplay {
  readonly outcomes: readonly CallOutcome[];
  /** Index of the first denied call, or `null` when every call was allowed. */
  readonly firstDenial: number | null;
}

export interface ReplayChange {
  readonly index: number;
  readonly call: SessionCall;
  readonly change: 'newly_denied' | 'newly_allowed';
  readonly before: Decision;
  readonly after: Decision;
}

export interface ReplayDiff {
  readonly evaluated: number;
  readonly changes: readonly ReplayChange[];
}

/**
 * Which earlier calls a temporal condition can see.
 * - `principal`: only calls by the same principal. This is the default event schema of the Dogwood package.
 * - `session`: every call of the session.
 * Which of the two Policy in AgentCore applies is not documented, so tests of sequence rules run under both.
 */
export type HistoryScope = 'principal' | 'session';

export interface EvaluationOptions {
  readonly history?: HistoryScope;
}

export interface Finding {
  readonly severity: 'error' | 'warning';
  /** The policy the finding is about, or `*` for a finding about the set as a whole. */
  readonly policyId: string;
  readonly message: string;
  /** Which checker reported it. */
  readonly source: 'cedar' | 'dogwood' | 'policy-kit';
}
