import { describe, expect, it } from 'vitest';
import { PLATFORM_BASELINE_RULES, checkCedar, compilePolicyTemplate, evaluatePolicies, type AuthzRequest, type PolicyRule } from '../src';

const T = 'tenant-a';
const req = (over: Partial<AuthzRequest> & { input?: Record<string, unknown>; principalType?: AuthzRequest['principal']['type']; action?: AuthzRequest['action'] } = {}): AuthzRequest => ({
  tenantId: T,
  principal: { type: over.principalType ?? 'Agent', id: 'agent-1', attrs: { tenantId: T } },
  action: over.action ?? { id: 'billing.issue_refund', groups: ['billing', 'risk:destructive'] },
  resource: { type: 'Connection', id: 'conn-1', attrs: { tenantId: T, connector: 'billing' } },
  context: { input: over.input ?? { amountCents: 5000 } },
  ...over,
});
const rule = (id: string, effect: PolicyRule['effect'], cedar: string): PolicyRule => ({ id, name: id, effect, cedar, enabled: true, source: 'tenant' });

const tenantRules: PolicyRule[] = [
  rule('allow-billing', 'allow', 'permit(principal, action in Action::"billing", resource);'),
  rule('refund-over-100', 'require_approval', compilePolicyTemplate({ principalType: 'Any', action: 'billing.issue_refund', field: 'amountCents', operator: '>', value: 10000 }, 'require_approval')),
  rule('refund-over-5000', 'deny', compilePolicyTemplate({ principalType: 'Any', action: 'billing.issue_refund', field: 'amountCents', operator: '>', value: 500000 }, 'deny')),
];
const rules = [...PLATFORM_BASELINE_RULES, ...tenantRules];

describe('Cedar policy decision point', () => {
  it('denies by default when no rule permits', () => {
    const d = evaluatePolicies(req(), PLATFORM_BASELINE_RULES);
    expect(d.effect).toBe('deny');
    expect(d.reasons[0]).toMatch(/default deny/);
  });

  it('agent destructive actions always need approval (platform baseline), even below tenant thresholds', () => {
    const d = evaluatePolicies(req({ input: { amountCents: 5000 } }), rules);
    expect(d.effect).toBe('require_approval');
    expect(d.matched).toContain('platform.agent-destructive-needs-approval');
  });

  it('workflow principal: small refund allowed, large refund needs approval, huge refund denied (most restrictive wins)', () => {
    const wf = { principalType: 'WorkflowRun' as const };
    expect(evaluatePolicies(req({ ...wf, input: { amountCents: 5000 } }), rules).effect).toBe('allow');
    expect(evaluatePolicies(req({ ...wf, input: { amountCents: 24000 } }), rules).effect).toBe('require_approval');
    expect(evaluatePolicies(req({ ...wf, input: { amountCents: 900000 } }), rules).effect).toBe('deny');
  });

  it('approval rules can never grant access on their own', () => {
    const onlyApproval = [rule('needs-approval', 'require_approval', 'permit(principal, action, resource);')];
    expect(evaluatePolicies(req({ principalType: 'WorkflowRun' }), onlyApproval).effect).toBe('deny');
  });

  it('rejects cross-tenant requests before evaluating any policy', () => {
    const r = req();
    r.resource.attrs.tenantId = 'tenant-b';
    expect(evaluatePolicies(r, [rule('allow-all', 'allow', 'permit(principal, action, resource);')]).effect).toBe('deny');
  });

  it('fails closed when a forbid rule errors (Cedar would otherwise skip it)', () => {
    const broken = [
      rule('allow-all', 'allow', 'permit(principal, action, resource);'),
      rule('bad-forbid', 'deny', 'forbid(principal, action, resource) when { context.input.missingField > 1 };'),
    ];
    const d = evaluatePolicies(req({ principalType: 'WorkflowRun' }), broken);
    expect(d.effect).toBe('deny');
    expect(d.reasons[0]).toMatch(/fail-closed/);
  });

  it('supports action groups by connector and by risk class, and decimal inputs', () => {
    const r = [rule('read-anything', 'allow', 'permit(principal is Agent, action in Action::"risk:read", resource);')];
    const read = req({ action: { id: 'tms.get_shipment', groups: ['tms', 'risk:read'] }, input: { weight: 12.5 } });
    expect(evaluatePolicies(read, r).effect).toBe('allow');
    const write = req({ action: { id: 'tms.update_shipment', groups: ['tms', 'risk:write'] } });
    expect(evaluatePolicies(write, r).effect).toBe('deny');
  });

  it('validates Cedar syntax and effect consistency', () => {
    expect(checkCedar('permit(principal, action, resource);', 'allow').ok).toBe(true);
    expect(checkCedar('permit(principal, action, resource);', 'deny').ok).toBe(false);
    expect(checkCedar('forbid(principal, action, resource) when { oops', 'deny').ok).toBe(false);
    expect(() => compilePolicyTemplate({ principalType: 'Any', action: 'x.y', field: 'a; drop', operator: '>', value: 1 }, 'deny')).toThrow();
  });
});
