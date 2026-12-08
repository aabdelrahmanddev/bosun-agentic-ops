import { describe, expect, it } from 'vitest';
import {
  ModelGateway,
  PLATFORM_BASELINE_RULES,
  ProviderError,
  ToolGateway,
  evaluateExpression,
  evaluatePolicies,
  runValidationRules,
  unsafeRegexReason,
  type AuthzRequest,
  type ModelRequest,
  type ProviderResult,
  type ResolvedTool,
  type ToolGatewayDeps,
} from '../src';

/** Regression tests for the security/reliability review fixes (2026-12). */
const T = 'tenant-a';
const ok: ProviderResult = { text: 'x', toolCalls: [], stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1 } };
const req: ModelRequest = { tenantId: T, task: 'generate', tier: 'small', system: 's', messages: [], attribution: {} };

describe('model gateway: throttling and timeouts', () => {
  const catalog = [
    { id: 'small-a', provider: 'p', tier: 'small' as const, family: 'f', inputPerMTok: 1, outputPerMTok: 1 },
    { id: 'small-b', provider: 'p', tier: 'small' as const, family: 'f', inputPerMTok: 1, outputPerMTok: 1 },
    { id: 'large-a', provider: 'p', tier: 'large' as const, family: 'f', inputPerMTok: 10, outputPerMTok: 10 },
  ];

  it('does not trip the breaker or escalate to the other tier when every same-tier model is throttled', async () => {
    const called: string[] = [];
    const gw = new ModelGateway({
      providers: [{ id: 'p', invoke: async (m) => (called.push(m), Promise.reject(new ProviderError('ThrottlingException', true, 'throttled'))) }],
      catalog,
      routing: async () => ({}),
      remainingBudgetUsd: async () => 100,
      recordUsage: async () => {},
      breaker: { failureThreshold: 1, cooldownMs: 60_000 },
    });
    const err = await gw.invoke(req).catch((e) => e);
    expect(err.code).toBe('MODEL_UNAVAILABLE');
    expect(called).toEqual(['small-a', 'small-b']); // large-a never called
    expect(err.details).toContainEqual({ modelId: 'large-a', skipped: 'not escalating tier after throttling' });
    expect(Object.values(gw.breakerStatus()).some((b) => b.open)).toBe(false);
  });

  it('still falls back across tiers on a real outage, and opens the breaker', async () => {
    const gw = new ModelGateway({
      providers: [{ id: 'p', invoke: async (m) => (m === 'large-a' ? ok : Promise.reject(new ProviderError('down', true, 'unavailable'))) }],
      catalog,
      routing: async () => ({}),
      remainingBudgetUsd: async () => 100,
      recordUsage: async () => {},
      breaker: { failureThreshold: 1, cooldownMs: 60_000 },
    });
    await expect(gw.invoke(req)).resolves.toMatchObject({ modelId: 'large-a', fallbackUsed: true });
    expect(gw.breakerStatus()['small-a']?.open).toBe(true);
  });

  it('aborts the provider call when the gateway times out', async () => {
    let signal: AbortSignal | undefined;
    const gw = new ModelGateway({
      providers: [{ id: 'p', invoke: (_m, _r, opts) => ((signal = opts?.signal), new Promise<ProviderResult>(() => undefined)) }],
      catalog: [catalog[0]!],
      routing: async () => ({}),
      remainingBudgetUsd: async () => 100,
      recordUsage: async () => {},
      timeoutMs: 5,
    });
    await expect(gw.invoke(req)).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    expect(signal?.aborted).toBe(true);
  });
});

describe('tenant-authored regex rules (ReDoS bounds)', () => {
  it('refuses nested quantifiers, backreferences and long patterns; accepts ordinary patterns', () => {
    expect(unsafeRegexReason('(a+)+$')).toMatch(/nested/);
    expect(unsafeRegexReason('(\\w*)*')).toMatch(/nested/);
    expect(unsafeRegexReason('(.)\\1')).toMatch(/backreference/);
    expect(unsafeRegexReason('a'.repeat(201))).toMatch(/longer/);
    expect(unsafeRegexReason('^[A-Z]{4}\\d{7}$')).toBeUndefined();
    expect(unsafeRegexReason('^(?:INV|PO)-\\d{4,8}$')).toBeUndefined();
  });

  it('reports an unsafe pattern as an invalid rule instead of running it', () => {
    const res = runValidationRules([{ id: 'r', kind: 'regex', value: 'a'.repeat(40) + '!', pattern: '(a+)+$', message: 'm' }]);
    expect(res.valid).toBe(false);
    expect(res.issues[0]?.message).toMatch(/invalid pattern: nested quantifiers/);
  });
});

describe('expressions: function lookup is own-property only', () => {
  it('does not resolve Object.prototype members as functions', () => {
    for (const fn of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      expect(() => evaluateExpression(`${fn}()`, {})).toThrow(/Unknown function|Unexpected|Invalid/);
    }
  });
});

describe('baseline policy: provenance and test runs', () => {
  const allowAll = { id: 'allow-all', name: 'allow', effect: 'allow' as const, cedar: 'permit(principal, action, resource);', enabled: true, source: 'tenant' as const };
  const runReq = (attrs: Record<string, unknown>, risk: 'read' | 'write' | 'destructive'): AuthzRequest => ({
    tenantId: T,
    principal: { type: 'WorkflowRun', id: 'run-1', attrs: { tenantId: T, ...attrs } },
    action: { id: 'tms.cancel_shipment', groups: ['tms', `risk:${risk}`] },
    resource: { type: 'Connection', id: 'c1', attrs: { tenantId: T, connector: 'tms' } },
    context: { risk },
  });

  it('a destructive action in a run an agent started needs approval even when tenant policy allows it', () => {
    expect(evaluatePolicies(runReq({ agentOriginated: true, isTest: false }, 'destructive'), [...PLATFORM_BASELINE_RULES, allowAll]).effect).toBe('require_approval');
    expect(evaluatePolicies(runReq({ agentOriginated: false, isTest: false }, 'destructive'), [...PLATFORM_BASELINE_RULES, allowAll]).effect).toBe('allow');
  });

  it('write effects of a test run need approval; reads do not', () => {
    expect(evaluatePolicies(runReq({ isTest: true }, 'write'), [...PLATFORM_BASELINE_RULES, allowAll]).effect).toBe('require_approval');
    expect(evaluatePolicies(runReq({ isTest: true }, 'read'), [...PLATFORM_BASELINE_RULES, allowAll]).effect).toBe('allow');
  });
});

describe('tool gateway: atomic idempotency reservation', () => {
  it('runs the side effect once when two calls with the same key race', async () => {
    const tool: ResolvedTool = {
      connection: { id: 'conn', name: 'tms', connectorId: 'tms', secretRef: 's', config: {} },
      connector: { id: 'tms', name: 'TMS', version: '1', category: 'logistics', description: '', auth: { type: 'api_key', fields: ['apiKey'] }, actions: [] },
      action: { id: 'update', name: 'Update', description: '', risk: 'read', inputSchema: { type: 'object' } },
    };
    const reserved = new Set<string>();
    let executions = 0;
    const deps: ToolGatewayDeps = {
      resolve: async () => tool,
      decide: async (r) => evaluatePolicies(r, [...PLATFORM_BASELINE_RULES, { id: 'a', name: 'a', effect: 'allow', cedar: 'permit(principal, action, resource);', enabled: true, source: 'tenant' }]),
      approvals: { find: async () => null, request: async () => ({ id: 'x' }), markExecuted: async () => {} },
      ledger: {
        get: async () => null, // both callers read "no prior entry" before either reserves
        reserve: async (e) => (reserved.has(e.idempotencyKey) ? false : (reserved.add(e.idempotencyKey), true)),
        put: async () => {},
        release: async () => {},
      },
      credentials: async () => ({}),
      execute: async () => (executions++, await new Promise((r) => setTimeout(r, 5)), { ok: true }),
      audit: async () => {},
      usage: async () => {},
    };
    const gw = new ToolGateway(deps);
    const call = { tenantId: T, principal: { type: 'User' as const, id: 'u', tenantId: T, label: 'u', attrs: {} }, toolRef: 'tms.update', input: {}, idempotencyKey: 'k1', attribution: {} };
    const [a, b] = await Promise.all([gw.invoke(call), gw.invoke(call)]);
    expect(executions).toBe(1);
    expect([a.status, b.status].sort()).toEqual(['error', 'ok']);
    expect([a, b].find((r) => r.status === 'error')).toMatchObject({ code: 'CONFLICT', retryable: true });
  });
});
