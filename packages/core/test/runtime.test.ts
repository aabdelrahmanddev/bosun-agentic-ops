import { describe, expect, it } from 'vitest';
import {
  AgentSpecSchema,
  ModelGateway,
  PLATFORM_BASELINE_RULES,
  ProviderError,
  ToolGateway,
  evaluatePolicies,
  runAgent,
  type HarnessPorts,
  type LedgerEntry,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ProviderResult,
  type ResolvedTool,
  type ToolGatewayDeps,
} from '../src';

const T = 'tenant-a';
const catalog = [
  { id: 'primary-small', provider: 'p1', tier: 'small' as const, family: 'f', inputPerMTok: 1, outputPerMTok: 2 },
  { id: 'backup-small', provider: 'p2', tier: 'small' as const, family: 'f', inputPerMTok: 1, outputPerMTok: 2 },
  { id: 'big', provider: 'p2', tier: 'large' as const, family: 'f', inputPerMTok: 10, outputPerMTok: 20 },
];
const ok = (text = 'hi'): ProviderResult => ({ text, toolCalls: [], stopReason: 'end', usage: { inputTokens: 100, outputTokens: 50 } });
const req = (): ModelRequest => ({ tenantId: T, task: 'generate', tier: 'small', system: 's', messages: [], attribution: {} });

describe('model gateway', () => {
  it('falls back to the next model when the primary provider is down and opens the circuit', async () => {
    const calls: string[] = [];
    const p1: ModelProvider = { id: 'p1', invoke: async (m) => (calls.push(m), Promise.reject(new ProviderError('503', true, 'unavailable'))) };
    const p2: ModelProvider = { id: 'p2', invoke: async (m) => (calls.push(m), ok()) };
    const usage: ModelResponse[] = [];
    const gw = new ModelGateway({
      providers: [p1, p2],
      catalog,
      routing: async () => ({}),
      remainingBudgetUsd: async () => 10,
      recordUsage: async (_r, res) => void usage.push(res),
      breaker: { failureThreshold: 1, cooldownMs: 60_000 },
    });
    const r1 = await gw.invoke(req());
    expect(r1.modelId).toBe('backup-small');
    expect(r1.fallbackUsed).toBe(true);
    await gw.invoke(req());
    expect(calls.filter((c) => c === 'primary-small')).toHaveLength(1); // circuit open: not retried
    expect(usage).toHaveLength(2);
    expect(usage[0].costUsd).toBeCloseTo((100 * 1 + 50 * 2) / 1e6);
  });

  it('refuses to call any model when the tenant budget is exhausted, and errors clearly when all fail', async () => {
    const down: ModelProvider = { id: 'p1', invoke: async () => Promise.reject(new ProviderError('x', true, 'unavailable')) };
    const broke = new ModelGateway({ providers: [down], catalog: [catalog[0]], routing: async () => ({}), remainingBudgetUsd: async () => 0, recordUsage: async () => {} });
    await expect(broke.invoke(req())).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    const gw = new ModelGateway({ providers: [down], catalog: [catalog[0]], routing: async () => ({}), remainingBudgetUsd: async () => 5, recordUsage: async () => {} });
    await expect(gw.invoke(req())).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE', retryable: true });
  });

  it('enforces tenant model allow-lists', async () => {
    const gw = new ModelGateway({ providers: [], catalog, routing: async () => ({ allowedModels: ['primary-small'] }), remainingBudgetUsd: async () => 5, recordUsage: async () => {} });
    expect(() => gw.route({ ...req(), modelId: 'big' }, { allowedModels: ['primary-small'] })).toThrow(/not allowed/);
  });
});

function toolGateway(overrides: Partial<ToolGatewayDeps> = {}) {
  const executed: Array<{ input: unknown; key: string }> = [];
  const ledger = new Map<string, LedgerEntry>();
  const approvals = new Map<string, { id: string; status: 'pending' | 'approved' | 'rejected' | 'executed'; hash: string }>();
  const tool: ResolvedTool = {
    connection: { id: 'conn-1', name: 'billing', connectorId: 'billing', secretRef: 'sec-1', config: {} },
    connector: { id: 'billing', name: 'Billing', version: '1', category: 'finance', description: '', auth: { type: 'api_key', fields: ['apiKey'] }, actions: [] },
    action: {
      id: 'issue_refund',
      name: 'Issue refund',
      description: '',
      risk: 'destructive',
      inputSchema: { type: 'object', required: ['amountCents'], properties: { amountCents: { type: 'integer', minimum: 1 } } },
    },
  };
  const deps: ToolGatewayDeps = {
    resolve: async (_t, ref) => (ref === 'billing.issue_refund' ? tool : null),
    decide: async (r) =>
      evaluatePolicies(r, [
        ...PLATFORM_BASELINE_RULES,
        { id: 'allow-billing', name: 'allow', effect: 'allow', cedar: 'permit(principal, action in Action::"billing", resource);', enabled: true, source: 'tenant' },
      ]),
    approvals: {
      find: async (_t, hash, id) => [...approvals.values()].find((a) => (id ? a.id === id : a.hash === hash)) ?? null,
      request: async ({ actionHash }) => {
        const id = `apr-${approvals.size + 1}`;
        approvals.set(id, { id, status: 'pending', hash: actionHash });
        return { id };
      },
      markExecuted: async (_t, id) => void (approvals.get(id)!.status = 'executed'),
    },
    ledger: {
      get: async (_t, k) => ledger.get(k) ?? null,
      reserve: async (e) => {
        if (ledger.has(e.idempotencyKey)) return false;
        ledger.set(e.idempotencyKey, { ...e, status: 'pending', durationMs: 0 });
        return true;
      },
      put: async (e) => void ledger.set(e.idempotencyKey, e),
      release: async (_t, k) => {
        if (ledger.get(k)?.status === 'pending') ledger.delete(k);
      },
    },
    credentials: async () => ({ apiKey: 'sk_live_secret' }),
    execute: async (_tool, input, cred, opts) => {
      executed.push({ input, key: opts.idempotencyKey });
      return { refundId: 'rf_1', echoedKey: cred.apiKey };
    },
    audit: async () => {},
    usage: async () => {},
    ...overrides,
  };
  return { gw: new ToolGateway(deps), executed, approvals, ledger };
}

const agentCall = (input: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  tenantId: T,
  principal: { type: 'Agent' as const, id: 'agent-1', tenantId: T, label: 'Agent', attrs: { allowedTools: ['billing.issue_refund'] } },
  toolRef: 'billing.issue_refund',
  input,
  idempotencyKey: 'run-1:1:0',
  attribution: {},
  ...extra,
});

describe('tool gateway (policy enforcement point)', () => {
  it('holds destructive agent actions for approval, then executes exactly the approved action once', async () => {
    const { gw, executed, approvals } = toolGateway();
    const first = await gw.invoke(agentCall({ amountCents: 2400 }));
    expect(first.status).toBe('pending_approval');
    expect(executed).toHaveLength(0);
    const again = await gw.invoke(agentCall({ amountCents: 2400 }));
    expect(again).toMatchObject({ status: 'pending_approval', approvalId: (first as { approvalId: string }).approvalId });
    expect(approvals.size).toBe(1);

    approvals.get('apr-1')!.status = 'approved';
    const exec = await gw.invoke(agentCall({ amountCents: 2400 }, { approvalId: 'apr-1' }));
    expect(exec.status).toBe('ok');
    // Credentials never leak through outputs.
    expect(JSON.stringify(exec)).not.toContain('sk_live_secret');
    const replay = await gw.invoke(agentCall({ amountCents: 2400 }, { approvalId: 'apr-1' }));
    expect(replay).toMatchObject({ status: 'ok', replayed: true });
    expect(executed).toHaveLength(1);

    // A different amount does not ride on the existing approval.
    const other = await gw.invoke(agentCall({ amountCents: 99999 }, { approvalId: undefined, idempotencyKey: 'run-1:2:0' }));
    expect(other.status).toBe('pending_approval');
  });

  it('rejects tools outside the agent definition, invalid input, and fails closed when the policy service is down', async () => {
    const { gw, executed } = toolGateway({ decide: async () => Promise.reject(new Error('policy store timeout')) });
    const notGranted = await gw.invoke({ ...agentCall({ amountCents: 1 }), principal: { ...agentCall({}).principal, attrs: { allowedTools: [] } } });
    expect(notGranted.status).toBe('denied');
    const invalid = await gw.invoke(agentCall({ amountCents: -5 }));
    expect(invalid).toMatchObject({ status: 'error', code: 'VALIDATION_FAILED' });
    const down = await gw.invoke(agentCall({ amountCents: 100 }));
    expect(down.status).toBe('denied');
    expect((down as { reason: string }).reason).toMatch(/failing closed/);
    expect(executed).toHaveLength(0);
  });
});

describe('agent harness', () => {
  const spec = AgentSpecSchema.parse({
    name: 'Refund agent',
    instructions: 'Handle refunds.',
    tools: ['billing.issue_refund'],
    knowledge: { enabled: true, topK: 2 },
    outputSchema: { type: 'object', required: ['summary'], properties: { summary: { type: 'string' } } },
    limits: { maxIterations: 4, maxToolCalls: 3 },
  });
  const ports = (script: ProviderResult[], over: Partial<HarnessPorts> = {}): HarnessPorts => {
    let i = 0;
    return {
      invokeModel: async () => ({ ...script[Math.min(i++, script.length - 1)], modelId: 'm', provider: 'p', costUsd: 0.001, latencyMs: 1, fallbackUsed: false, attempts: [] }),
      listTools: async () => [{ modelName: 'billing__issue_refund', toolRef: 'billing.issue_refund', kind: 'connector', description: '', inputSchema: {} }],
      invokeTool: async () => ({ status: 'pending_approval', approvalId: 'apr-9', decision: { effect: 'require_approval', matched: [], reasons: [], errors: [] } }),
      retrieveContext: async () => [{ id: 'k1', title: 'Refund SOP', text: 'Refunds over 100 EUR need approval', source: 'kb:k1', score: 1 }],
      now: () => Date.now(),
      ...over,
    };
  };

  it('blocks tools the model invents (prompt injection) and records pending approvals', async () => {
    const r = await runAgent(
      { tenantId: T, runKey: 'ar-1', spec, input: 'refund 24 EUR', attribution: {} },
      ports([
        { text: '', toolCalls: [{ id: 't1', name: 'tms__cancel_shipment', input: {} }, { id: 't2', name: 'billing__issue_refund', input: { amountCents: 2400 } }], stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 10 } },
        { text: '{"summary":"refund submitted for approval"}', toolCalls: [], stopReason: 'end', usage: { inputTokens: 10, outputTokens: 10 } },
      ]),
    );
    expect(r.status).toBe('completed');
    expect(r.deniedActions[0].toolRef).toBe('tms__cancel_shipment');
    expect(r.pendingApprovals).toEqual(['apr-9']);
    expect(r.output).toEqual({ summary: 'refund submitted for approval' });
  });

  it('repairs invalid structured output once, then fails; degrades when knowledge is unavailable', async () => {
    const bad = { text: 'not json', toolCalls: [], stopReason: 'end' as const, usage: { inputTokens: 1, outputTokens: 1 } };
    const r = await runAgent(
      { tenantId: T, runKey: 'ar-2', spec, input: 'x', attribution: {} },
      ports([bad, bad], { retrieveContext: async () => Promise.reject(new Error('kb down')) }),
    );
    expect(r.status).toBe('failed');
    expect(r.error?.code).toBe('OUTPUT_INVALID');
    expect(r.contextDegraded).toBe(true);
    expect(r.usage.modelCalls).toBe(2);
  });

  it('stops at the iteration budget', async () => {
    const loop = { text: '', toolCalls: [{ id: 'a', name: 'billing__issue_refund', input: { amountCents: 1 } }], stopReason: 'tool_use' as const, usage: { inputTokens: 1, outputTokens: 1 } };
    const r = await runAgent({ tenantId: T, runKey: 'ar-3', spec, input: 'x', attribution: {}, tenantMaxIterations: 2 }, ports([loop]));
    expect(r.status).toBe('budget_exceeded');
    expect(r.usage.modelCalls).toBe(2);
  });
});
