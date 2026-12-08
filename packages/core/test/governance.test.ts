import { describe, expect, it } from 'vitest';
import {
  ModelGateway,
  PLATFORM_BASELINE_RULES,
  ToolGateway,
  assessCapabilities,
  egressTarget,
  evaluatePolicies,
  matchEgress,
  parseEmailList,
  validateEgressPattern,
  type EgressTarget,
  type ModelRequest,
  type ResolvedTool,
  type ToolGatewayDeps,
} from '../src';

const T = 'tenant-a';

function emailTool(): ResolvedTool {
  return {
    connection: { id: 'conn-mail', name: 'email', connectorId: 'email', secretRef: 'sec-1', config: {} },
    connector: { id: 'email', name: 'Email', version: '1', category: 'communication', description: '', auth: { type: 'api_key', fields: ['apiKey'] }, actions: [] },
    action: {
      id: 'send_email',
      name: 'Send email',
      description: '',
      risk: 'write',
      inputSchema: { type: 'object', required: ['to'], properties: { to: { type: 'string' }, cc: { type: 'string' }, body: { type: 'string' } } },
      egress: { channel: 'email', fields: ['to', 'cc'] },
    },
  };
}

describe('egress rules: destinations and matching', () => {
  it('parses recipient lists and matches domains, subdomains, single addresses and wildcards', () => {
    expect(parseEmailList('Jane <Jane@X.example>, ops@y.example; z@w.example')).toEqual(['jane@x.example', 'ops@y.example', 'z@w.example']);
    expect(matchEgress('email', 'logistics@bergmann.example', ['bergmann.example'])).toBe('bergmann.example');
    expect(matchEgress('email', 'a@eu.bergmann.example', ['bergmann.example'])).toBeNull();
    expect(matchEgress('email', 'a@eu.bergmann.example', ['*.bergmann.example'])).toBe('*.bergmann.example');
    expect(matchEgress('email', 'a@evilbergmann.example', ['*.bergmann.example'])).toBeNull(); // whole labels only
    expect(matchEgress('email', 'ceo@bergmann.example', ['ops@bergmann.example'])).toBeNull();
    expect(matchEgress('email', 'attacker@evil.example', ['bergmann.example'])).toBeNull();
    // a look-alike domain is not a subdomain
    expect(matchEgress('email', 'x@bergmann.example.evil.example', ['bergmann.example'])).toBeNull();
    expect(matchEgress('chat', '#ocean-import-ops', ['#ocean-import-ops'])).toBe('#ocean-import-ops');
    expect(matchEgress('chat', '#general', ['#ops-*'])).toBeNull();
    expect(matchEgress('http', 'api.carrier.example', ['*.carrier.example'])).toBe('*.carrier.example');
    expect(matchEgress('http', 'anything.example', ['*'])).toBe('*');
  });

  it('derives destinations from the action spec and refuses what it cannot parse', () => {
    const tool = emailTool();
    expect(egressTarget(tool, { to: 'a@x.example, b@y.example', cc: 'a@x.example' })).toEqual({ channel: 'email', destinations: ['a@x.example', 'b@y.example'] });
    expect(egressTarget(tool, { to: 'not an address' })?.invalid).toMatch(/not an e-mail address/);
    const http: ResolvedTool = { ...tool, connection: { ...tool.connection, config: { baseUrl: 'https://api.carrier.example/v1/' } }, action: { ...tool.action, egress: { channel: 'http' } } };
    expect(egressTarget(http, { path: 'tracking/1' })?.destinations).toEqual(['api.carrier.example']);
    expect(egressTarget(http, { path: 'https://evil.example/x' })?.destinations).toEqual(['evil.example']);
    expect(egressTarget({ ...tool, action: { ...tool.action, egress: undefined } }, { to: 'a@x.example' })).toBeNull();
  });

  it('validates the patterns an administrator enters', () => {
    expect(validateEgressPattern('email', 'bergmann.example')).toBeNull();
    expect(validateEgressPattern('email', '*.bergmann.example')).toBeNull();
    expect(validateEgressPattern('email', 'ops@bergmann.example')).toBeNull();
    expect(validateEgressPattern('email', 'bergmann')).toMatch(/domain/);
    expect(validateEgressPattern('chat', '#ocean-import-ops')).toBeNull();
    expect(validateEgressPattern('http', 'api.carrier.example:8443')).toBeNull();
    expect(validateEgressPattern('http', 'http://api.carrier.example')).toMatch(/host/);
  });
});

describe('tool gateway: egress step', () => {
  function gateway(egress: ToolGatewayDeps['egress'], audits: string[] = []) {
    const sent: unknown[] = [];
    let approvalsRequested = 0;
    const deps: ToolGatewayDeps = {
      resolve: async () => emailTool(),
      decide: async (r) =>
        evaluatePolicies(r, [...PLATFORM_BASELINE_RULES, { id: 'allow-all', name: 'allow', effect: 'allow', cedar: 'permit(principal, action, resource);', enabled: true, source: 'tenant' }]),
      approvals: { find: async () => null, request: async () => ({ id: `apr-${++approvalsRequested}` }), markExecuted: async () => {} },
      ledger: { get: async () => null, reserve: async () => true, put: async () => {}, release: async () => {} },
      credentials: async () => ({ apiKey: 'k' }),
      execute: async (_t, input) => (sent.push(input), { messageId: 'm1' }),
      egress,
      audit: async (e) => void audits.push(e.action),
      usage: async () => {},
    };
    return { gw: new ToolGateway(deps), sent, approvals: () => approvalsRequested };
  }
  const call = (to: string) => ({
    tenantId: T,
    principal: { type: 'WorkflowRun' as const, id: 'run-1', tenantId: T, label: 'run', attrs: {} },
    toolRef: 'email.send_email',
    input: { to, body: 'b' },
    idempotencyKey: `run-1:${to}`,
    attribution: {},
  });
  const rules = (mode: 'enforce' | 'monitor', allowed: string[]) => async (_t: string, target: EgressTarget) => ({
    mode,
    unlisted: target.destinations.filter((d) => !matchEgress(target.channel, d, allowed)),
  });

  it('enforce: refuses unlisted destinations before credentials or the connector are touched', async () => {
    const audits: string[] = [];
    const { gw, sent } = gateway(rules('enforce', ['bergmann.example']), audits);
    expect((await gw.invoke(call('logistics@bergmann.example'))).status).toBe('ok');
    const r = await gw.invoke(call('logistics@bergmann.example, attacker@evil.example'));
    expect(r).toMatchObject({ status: 'denied', code: 'EGRESS_DENIED' });
    expect((r as { reason: string }).reason).toContain('attacker@evil.example');
    expect((r as { reason: string }).reason).not.toContain('logistics@');
    expect(sent).toHaveLength(1);
    expect(audits).toContain('egress.denied');
    expect((await gw.preview(call('attacker@evil.example'))).outcome).toBe('denied');
  });

  it('monitor: lets the call through and records the unlisted destination', async () => {
    const audits: string[] = [];
    const { gw, sent } = gateway(rules('monitor', []), audits);
    expect((await gw.invoke(call('someone@new.example'))).status).toBe('ok');
    expect(sent).toHaveLength(1);
    expect(audits).toEqual(['egress.unlisted', 'tool.invoked']);
  });

  it('fails closed when the rule store is unreachable, and never asks a person to approve an unsendable call', async () => {
    const { gw, sent } = gateway(async () => Promise.reject(new Error('timeout')));
    const down = await gw.invoke(call('logistics@bergmann.example'));
    expect(down).toMatchObject({ status: 'denied', code: 'EGRESS_DENIED' });
    expect((down as { reason: string }).reason).toMatch(/failing closed/);
    expect(sent).toHaveLength(0);

    // A destructive agent action to an unlisted destination: denied outright, no approval request is created.
    const { gw: gw2, approvals } = gateway(rules('enforce', []));
    const destructive = emailTool();
    destructive.action.risk = 'destructive';
    (gw2 as unknown as { deps: ToolGatewayDeps }).deps.resolve = async () => destructive;
    const agent = { ...call('attacker@evil.example'), principal: { type: 'Agent' as const, id: 'ag-1', tenantId: T, label: 'agent', attrs: { allowedTools: ['email.send_email'] } } };
    expect((await gw2.invoke(agent)).status).toBe('denied');
    expect(approvals()).toBe(0);
  });
});

describe('model gateway: spend scopes', () => {
  it('refuses a call when a workspace or run budget is used up, before any provider is called', async () => {
    let providerCalls = 0;
    const gw = new ModelGateway({
      providers: [{ id: 'p', invoke: async () => (providerCalls++, { text: 'x', toolCalls: [], stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1 } }) }],
      catalog: [{ id: 'm', provider: 'p', tier: 'small', family: 'f', inputPerMTok: 1, outputPerMTok: 1 }],
      routing: async () => ({}),
      remainingBudgetUsd: async () => 100,
      scopedBudgets: async (r) => (r.attribution.runId === 'r-over' ? [{ scope: 'run r-over', remainingUsd: 0 }] : [{ scope: 'workspace "Ocean"', remainingUsd: 5 }]),
      recordUsage: async () => {},
    });
    const req = (runId: string): ModelRequest => ({ tenantId: T, task: 'generate', tier: 'small', system: 's', messages: [], attribution: { runId } });
    await expect(gw.invoke(req('r-ok'))).resolves.toMatchObject({ modelId: 'm' });
    await expect(gw.invoke(req('r-over'))).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED', message: expect.stringContaining('run r-over') });
    expect(providerCalls).toBe(1);
  });
});

describe('capability profile (Rule of Two)', () => {
  it('flags untrusted input + private data + an ungated outbound action, and accepts it once that action is gated', () => {
    const readOnly = assessCapabilities({ knowledge: true, tools: [{ ref: 'tms.get_shipment', risk: 'read', gate: 'allow' }], workflowTools: [], subAgents: [] });
    expect(readOnly).toMatchObject({ privateData: true, stateChange: false, ruleOfTwo: true });

    const risky = assessCapabilities({
      knowledge: true,
      tools: [
        { ref: 'tms.get_shipment', risk: 'read', gate: 'allow' },
        { ref: 'email.send_email', risk: 'write', gate: 'allow', egress: 'email' },
      ],
      workflowTools: [],
      subAgents: [],
    });
    expect(risky).toMatchObject({ privateData: true, stateChange: true, ruleOfTwo: false, ungated: ['email.send_email'] });

    const gated = assessCapabilities({
      knowledge: false,
      tools: [
        { ref: 'crm.find_customer', risk: 'read', gate: 'allow' },
        { ref: 'billing.issue_refund', risk: 'destructive', gate: 'require_approval' },
      ],
      workflowTools: [],
      subAgents: [],
    });
    expect(gated).toMatchObject({ ruleOfTwo: true, gated: ['billing.issue_refund'], ungated: [] });

    // a tool the policy never permits adds nothing; a sub-agent's capabilities count for the delegating agent
    const denied = assessCapabilities({ knowledge: true, tools: [{ ref: 'tms.cancel_shipment', risk: 'destructive', gate: 'deny' }], workflowTools: [], subAgents: [] });
    expect(denied).toMatchObject({ stateChange: false, blocked: ['tms.cancel_shipment'] });
    const delegating = assessCapabilities({ knowledge: false, tools: [], workflowTools: [], subAgents: [{ id: 's', name: 'Mailer', profile: risky }] });
    expect(delegating).toMatchObject({ privateData: true, stateChange: true, ruleOfTwo: false });
  });
});
