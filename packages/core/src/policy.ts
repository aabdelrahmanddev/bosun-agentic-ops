import * as cedar from '@cedar-policy/cedar-wasm/nodejs';

/**
 * Deterministic policy decision point (PDP).
 *
 * Policies are Cedar, the same language used by Amazon Verified Permissions and Bedrock AgentCore Policy,
 * so tenant rules stay portable to managed enforcement points. The platform database is the source of truth
 * for rules; Cedar is the evaluation engine.
 *
 * Two policy sets are evaluated separately so an approval rule can never grant access:
 *   1. access set   — `permit` (effect allow) and `forbid` (effect deny). Default deny.
 *   2. approval set — `permit` rules whose match means "a human must approve this permitted action".
 * Outcome: deny if access denies; otherwise require_approval if any approval rule matches; otherwise allow.
 *
 * Fail closed: Cedar skips policies that error during evaluation. For a forbid or approval rule that would
 * silently weaken security, so any evaluation error on a restrictive rule turns the decision into deny.
 */

export type PolicyEffect = 'allow' | 'require_approval' | 'deny';

export interface PolicyRule {
  id: string;
  name: string;
  effect: PolicyEffect;
  cedar: string;
  enabled: boolean;
  source: 'platform' | 'tenant';
  description?: string;
}

export interface AuthzRequest {
  tenantId: string;
  principal: { type: 'User' | 'Agent' | 'WorkflowRun'; id: string; attrs: Record<string, unknown> };
  /** Cedar action id, e.g. "tms.update_shipment"; groups e.g. ["tms", "risk:write"] become action parents. */
  action: { id: string; groups: string[] };
  resource: { type: string; id: string; attrs: Record<string, unknown> };
  context: Record<string, unknown>;
}

export interface PolicyDecision {
  effect: PolicyEffect;
  matched: string[];
  reasons: string[];
  errors: string[];
}

/** Non-overridable rules owned by the platform. Tenants add rules; they cannot remove these. */
export const PLATFORM_BASELINE_RULES: PolicyRule[] = [
  {
    id: 'platform.tenant-boundary',
    name: 'Tenant boundary',
    description: 'Principal and resource must belong to the same tenant (defence in depth behind RLS).',
    effect: 'deny',
    source: 'platform',
    enabled: true,
    cedar:
      'forbid(principal, action, resource) unless { principal has tenantId && resource has tenantId && principal.tenantId == resource.tenantId };',
  },
  {
    id: 'platform.agent-destructive-needs-approval',
    name: 'Agents need human approval for destructive actions',
    description: 'Any action classified destructive (payments, cancellations, deletions) proposed by an agent waits for a human.',
    effect: 'require_approval',
    source: 'platform',
    enabled: true,
    cedar: 'permit(principal is Agent, action in Action::"risk:destructive", resource);',
  },
  {
    id: 'platform.agent-originated-run-destructive-needs-approval',
    name: 'Workflow runs started by agents need approval for destructive actions',
    description: 'A workflow an agent starts runs on model-written input: it gets the same approval gate as the agent itself.',
    effect: 'require_approval',
    source: 'platform',
    enabled: true,
    cedar: 'permit(principal is WorkflowRun, action in Action::"risk:destructive", resource) when { principal has agentOriginated && principal.agentOriginated };',
  },
  {
    id: 'platform.test-run-effects-need-approval',
    name: 'Test runs of drafts need approval for state changes',
    description: 'Drafts have not been reviewed or published: their write and destructive actions wait for a human.',
    effect: 'require_approval',
    source: 'platform',
    enabled: true,
    cedar:
      'permit(principal is WorkflowRun, action, resource) when { principal has isTest && principal.isTest && (context has risk && (context.risk == "write" || context.risk == "destructive")) };',
  },
];

// ---------------------------------------------------------------------------------------------------------------

type CedarJson = string | number | boolean | CedarJson[] | { [k: string]: CedarJson };

/** Cedar has no null and no floats. Integers stay Long, non-integers become decimal(), nulls are dropped. */
export function toCedarValue(v: unknown, depth = 0): CedarJson | undefined {
  if (depth > 10 || v === null || v === undefined) return undefined;
  if (typeof v === 'boolean' || typeof v === 'string') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return undefined;
    if (Number.isInteger(v)) return v;
    return { __extn: { fn: 'decimal', arg: v.toFixed(4) } };
  }
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map((x) => toCedarValue(x, depth + 1)).filter((x): x is CedarJson => x !== undefined);
  if (typeof v === 'object') {
    const out: Record<string, CedarJson> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      const c = toCedarValue(val, depth + 1);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  return undefined;
}

interface CedarAnswer {
  decision: 'allow' | 'deny';
  reason: string[];
  errors: Array<{ policyId: string; message: string }>;
  failure?: string;
}

function cedarIsAuthorized(req: AuthzRequest, rules: PolicyRule[]): CedarAnswer {
  if (rules.length === 0) return { decision: 'deny', reason: [], errors: [] };
  const staticPolicies: Record<string, string> = {};
  for (const r of rules) staticPolicies[r.id] = r.cedar;
  const actionUid = { type: 'Action', id: req.action.id };
  const entities = [
    { uid: { type: req.principal.type, id: req.principal.id }, attrs: toCedarValue(req.principal.attrs) ?? {}, parents: [] },
    { uid: { type: req.resource.type, id: req.resource.id }, attrs: toCedarValue(req.resource.attrs) ?? {}, parents: [] },
    { uid: actionUid, attrs: {}, parents: req.action.groups.map((g) => ({ type: 'Action', id: g })) },
  ];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const answer: any = (cedar as any).isAuthorized({
    principal: { type: req.principal.type, id: req.principal.id },
    action: actionUid,
    resource: { type: req.resource.type, id: req.resource.id },
    context: toCedarValue(req.context) ?? {},
    policies: { staticPolicies },
    entities,
  });
  if (answer?.type !== 'success') {
    const msg = (answer?.errors ?? []).map((e: { message: string }) => e.message).join('; ') || 'unknown Cedar failure';
    return { decision: 'deny', reason: [], errors: [], failure: msg };
  }
  const resp = answer.response;
  return {
    decision: resp.decision,
    reason: resp.diagnostics?.reason ?? [],
    errors: (resp.diagnostics?.errors ?? []).map((e: { policyId: string; error: { message: string } }) => ({
      policyId: e.policyId,
      message: e.error?.message ?? 'error',
    })),
  };
}

const deny = (reasons: string[], errors: string[] = [], matched: string[] = []): PolicyDecision => ({
  effect: 'deny',
  matched,
  reasons,
  errors,
});

export function evaluatePolicies(req: AuthzRequest, allRules: PolicyRule[]): PolicyDecision {
  // Structural invariant first: never even consult policies for a cross-tenant request.
  if (req.principal.attrs.tenantId !== req.tenantId || req.resource.attrs.tenantId !== req.tenantId) {
    return deny(['cross-tenant request rejected by platform invariant']);
  }
  const rules = allRules.filter((r) => r.enabled);
  const byId = new Map(rules.map((r) => [r.id, r]));
  const name = (id: string) => byId.get(id)?.name ?? id;

  const access = rules.filter((r) => r.effect === 'allow' || r.effect === 'deny');
  const a = cedarIsAuthorized(req, access);
  if (a.failure) return deny([`policy evaluation failed: ${a.failure}`], [a.failure]);
  const restrictiveErrors = a.errors.filter((e) => byId.get(e.policyId)?.effect === 'deny');
  if (restrictiveErrors.length) {
    return deny(
      restrictiveErrors.map((e) => `fail-closed: deny rule "${name(e.policyId)}" could not be evaluated`),
      restrictiveErrors.map((e) => `${e.policyId}: ${e.message}`),
    );
  }
  if (a.decision === 'deny') {
    return a.reason.length
      ? deny(a.reason.map((id) => `forbidden by "${name(id)}"`), [], a.reason)
      : deny(['no policy permits this action (default deny)']);
  }

  const approvalRules = rules.filter((r) => r.effect === 'require_approval');
  if (approvalRules.length) {
    const b = cedarIsAuthorized(req, approvalRules);
    if (b.failure) return deny([`approval policy evaluation failed: ${b.failure}`], [b.failure]);
    if (b.errors.length) {
      return deny(
        b.errors.map((e) => `fail-closed: approval rule "${name(e.policyId)}" could not be evaluated`),
        b.errors.map((e) => `${e.policyId}: ${e.message}`),
      );
    }
    if (b.decision === 'allow' && b.reason.length) {
      return {
        effect: 'require_approval',
        matched: [...a.reason, ...b.reason],
        reasons: b.reason.map((id) => `approval required by "${name(id)}"`),
        errors: [],
      };
    }
  }
  return { effect: 'allow', matched: a.reason, reasons: a.reason.map((id) => `permitted by "${name(id)}"`), errors: [] };
}

/** Syntax check used when tenants save a rule. Returns the parser message on failure. */
export function checkCedar(text: string, effect: PolicyEffect): { ok: boolean; error?: string } {
  const trimmed = text.trim();
  if (effect === 'deny' && !trimmed.startsWith('forbid')) return { ok: false, error: 'deny rules must be a Cedar forbid policy' };
  if (effect !== 'deny' && !trimmed.startsWith('permit')) return { ok: false, error: 'allow and approval rules must be a Cedar permit policy' };
  if ((trimmed.match(/;/g) ?? []).length !== 1) return { ok: false, error: 'exactly one policy per rule' };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res: any = (cedar as any).checkParsePolicySet({ staticPolicies: trimmed });
  if (res?.type === 'success') return { ok: true };
  return { ok: false, error: (res?.errors ?? []).map((e: { message: string }) => e.message).join('; ') || 'invalid Cedar' };
}

/**
 * Business-user rule templates. The UI never asks a business user to write Cedar; it fills a template
 * and the platform compiles it. Engineers can still author raw Cedar with policy:manage.
 */
export interface PolicyTemplate {
  principalType: 'Any' | 'User' | 'Agent' | 'WorkflowRun';
  /** "tms.update_shipment" (one action), "tms" (all actions of a connector) or "risk:destructive" (a risk class) */
  action: string;
  field?: string;
  operator?: '>' | '>=' | '<' | '<=' | '==' | '!=' | 'has';
  value?: number | string | boolean;
}

const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ACTION_RE = /^[a-z0-9_:-]+(\.[a-z0-9_]+)?$/;

export function compilePolicyTemplate(t: PolicyTemplate, effect: PolicyEffect): string {
  if (!ACTION_RE.test(t.action)) throw new Error(`invalid action "${t.action}"`);
  const principal = t.principalType === 'Any' ? 'principal' : `principal is ${t.principalType}`;
  const action = t.action.includes('.') ? `action == Action::${JSON.stringify(t.action)}` : `action in Action::${JSON.stringify(t.action)}`;
  let when = '';
  if (t.field) {
    if (!FIELD_RE.test(t.field)) throw new Error(`invalid field "${t.field}"`);
    if (t.operator === 'has' || t.operator === undefined) {
      when = ` when { context.input has ${t.field} }`;
    } else {
      if (t.value === undefined) throw new Error('value required for comparison');
      if (typeof t.value !== 'number' && ['>', '>=', '<', '<='].includes(t.operator)) throw new Error('numeric comparison needs a number');
      if (typeof t.value === 'number' && !Number.isInteger(t.value)) throw new Error('use integers (e.g. cents) in policy thresholds');
      when = ` when { context.input has ${t.field} && context.input.${t.field} ${t.operator} ${JSON.stringify(t.value)} }`;
    }
  }
  return `${effect === 'deny' ? 'forbid' : 'permit'}(${principal}, ${action}, resource)${when};`;
}
