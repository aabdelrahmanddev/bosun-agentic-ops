import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { INVESTIGATOR_SPEC, MANIFEST_CLEAN, MANIFEST_DISCREPANCY } from '../src/seed/fixtures';
import { setup, type Ctx } from './helpers';

/**
 * Governance controls taken from the "AI operating layer" comparison (docs/research/ai-operating-layer.md):
 * egress containment (ADR-0036), the Rule of Two at publish (ADR-0037), spend scopes (ADR-0039) and the
 * review report (ADR-0040). Hanse runs egress in enforce mode, Northwind in monitor mode.
 */
describe('governance controls', () => {
  let c: Ctx;
  beforeAll(async () => {
    c = await setup();
  });
  afterAll(async () => {
    await c.p.close();
  });

  const hanse = () => c.seed.hanse.tenantId;
  const runOf = async (id: string) => (await c.as('hanse', 'anna', 'GET', `/api/runs/${id}`)).body;
  const notify = async (to: string) => {
    const r = await c.as('hanse', 'anna', 'POST', `/api/workflows/${c.seed.hanse.workflows.notify}/run`, { payload: { to, subject: 'Manifest update', body: 'Hello' } });
    expect(r.status).toBe(200);
    await c.drain();
    return r.body.runId as string;
  };

  describe('egress (contain the data)', () => {
    it('enforce: e-mail to a domain the tenant has not allowed is refused before anything is sent or recorded as sent', async () => {
      const sentBefore = c.sandbox('hanse', 'email').emails.length;
      const runId = await notify('attacker@evil.example');
      const r = await runOf(runId);
      expect(r.status).toBe('failed');
      expect(r.error.code).toBe('EGRESS_DENIED');
      expect(r.error.message).toContain('attacker@evil.example');
      expect(c.sandbox('hanse', 'email').emails).toHaveLength(sentBefore);
      const ledger = await c.p.db.tenant(hanse(), (q) => q.q('select count(*)::int as n from tool_invocations where idempotency_key like $1', [`${runId}:%`]));
      expect(ledger[0].n).toBe(0);
      const audit = (await c.as('hanse', 'anna', 'GET', '/api/audit')).body;
      expect(audit.find((e: any) => e.action === 'egress.denied')?.details).toMatchObject({ channel: 'email', destinations: ['attacker@evil.example'] });

      // a booked customer's domain is allowed
      expect((await runOf(await notify('logistics@bergmann.example'))).status).toBe('succeeded');
      expect(c.sandbox('hanse', 'email').emails).toHaveLength(sentBefore + 1);
    });

    it('rules are managed by administrators, validated, audited, and take effect on the next call', async () => {
      expect((await c.as('hanse', 'ben', 'POST', '/api/governance/egress', { channel: 'email', pattern: 'partner.example' })).status).toBe(403);
      expect((await c.as('hanse', 'vic', 'GET', '/api/governance')).status).toBe(200); // read-only for viewers
      expect((await c.as('hanse', 'anna', 'POST', '/api/governance/egress', { channel: 'email', pattern: 'not a domain' })).status).toBe(422);
      const added = await c.as('hanse', 'anna', 'POST', '/api/governance/egress', { channel: 'email', pattern: 'Partner.Example', note: 'New agent in Rotterdam' });
      expect(added.status).toBe(200);
      expect(added.body.pattern).toBe('partner.example');
      expect((await c.as('hanse', 'anna', 'POST', '/api/governance/egress', { channel: 'email', pattern: 'partner.example' })).status).toBe(409);
      expect((await runOf(await notify('desk@partner.example'))).status).toBe('succeeded');

      expect((await c.as('hanse', 'anna', 'DELETE', `/api/governance/egress/${added.body.id}`)).status).toBe(200);
      expect((await runOf(await notify('desk@partner.example'))).error.code).toBe('EGRESS_DENIED');
      const actions = (await c.as('hanse', 'anna', 'GET', '/api/audit')).body.map((e: any) => e.action);
      expect(actions).toEqual(expect.arrayContaining(['egress.rule_added', 'egress.rule_removed']));
      // Northwind does not see Hanse's rules (row-level security)
      const nw = (await c.as('northwind', 'olivia', 'GET', '/api/governance')).body;
      expect(nw.egressRules.map((r: any) => r.pattern)).toEqual(['example.com']);
    });

    it('monitor: an unlisted destination is allowed, recorded, and shows up in the review', async () => {
      const tenantId = c.seed.northwind.tenantId;
      const r = await c.p.tools.invoke({
        tenantId,
        principal: { type: 'WorkflowRun', id: 'gov-test', tenantId, label: 'test run', attrs: {} },
        toolRef: 'email.send_email',
        input: { to: 'stranger@unknown.example', subject: 'Re: question', body: 'Thanks' },
        idempotencyKey: 'gov-test:1',
        attribution: {},
      });
      expect(r.status).toBe('ok');
      const review = (await c.as('northwind', 'olivia', 'GET', '/api/governance/review')).body;
      expect(review.settings.egressMode).toBe('monitor');
      expect(review.egress).toContainEqual(expect.objectContaining({ action: 'egress.unlisted', channel: 'email', destination: 'stranger@unknown.example' }));
      expect(review.recommendations).toContainEqual(expect.objectContaining({ kind: 'egress', subject: 'email: stranger@unknown.example' }));
    });
  });

  describe('Rule of Two at publish (scope the access)', () => {
    const investigator = () => c.seed.hanse.agents.investigator;
    const withEmail = { ...INVESTIGATOR_SPEC, tools: [...INVESTIGATOR_SPEC.tools, 'email.send_email'] };

    it('the seeded agents are within the Rule of Two', async () => {
      const cap = (await c.as('hanse', 'ben', 'GET', `/api/agents/${investigator()}/capabilities`)).body;
      expect(cap.published).toMatchObject({ untrustedInput: true, privateData: true, stateChange: false, ruleOfTwo: true });
      const triage = (await c.as('northwind', 'sam', 'GET', `/api/agents/${c.seed.northwind.agents.triage}/capabilities`)).body;
      expect(triage.published).toMatchObject({ privateData: true, stateChange: true, ruleOfTwo: true, gated: ['billing.issue_refund'] });
    });

    it('a grant the policy never permits is reported as blocked, not as a capability', async () => {
      expect((await c.as('hanse', 'ben', 'PUT', `/api/agents/${investigator()}`, { spec: withEmail })).status).toBe(200);
      const cap = (await c.as('hanse', 'ben', 'GET', `/api/agents/${investigator()}/capabilities`)).body;
      expect(cap.draft).toMatchObject({ stateChange: false, ruleOfTwo: true, blocked: ['email.send_email'] });
    });

    it('warn publishes and records the warning; enforce refuses; gating the action with an approval makes it acceptable', async () => {
      const allow = await c.as('hanse', 'anna', 'POST', '/api/policies', {
        name: 'Agents may e-mail customers',
        effect: 'allow',
        cedar: 'permit(principal is Agent, action == Action::"email.send_email", resource);',
      });
      expect(allow.status).toBe(200);
      const cap = (await c.as('hanse', 'ben', 'GET', `/api/agents/${investigator()}/capabilities`)).body;
      expect(cap.draft).toMatchObject({ privateData: true, stateChange: true, ruleOfTwo: false, ungated: ['email.send_email'] });

      // warn (the default): published, with the profile in the response and a warning in the audit trail
      const warned = await c.as('hanse', 'ben', 'POST', `/api/agents/${investigator()}/publish`, { changelog: 'adds e-mail' });
      expect(warned.status).toBe(200);
      expect(warned.body.capabilities.ruleOfTwo).toBe(false);
      const published = (await c.as('hanse', 'anna', 'GET', '/api/audit')).body.find((e: any) => e.action === 'agent.published' && e.resourceId === investigator());
      expect(published.outcome).toBe('warning');

      // enforce: the same definition cannot be published again
      expect((await c.as('hanse', 'ben', 'PATCH', '/api/governance/settings', { capabilityPolicy: 'enforce' })).status).toBe(403);
      expect((await c.as('hanse', 'anna', 'PATCH', '/api/governance/settings', { capabilityPolicy: 'enforce' })).status).toBe(200);
      const refused = await c.as('hanse', 'ben', 'POST', `/api/agents/${investigator()}/publish`, {});
      expect(refused.status).toBe(403);
      expect(refused.body.error.code).toBe('POLICY_DENIED');
      expect(refused.body.error.message).toContain('email.send_email');

      // a person approves each e-mail the agent proposes: all three properties, but the outbound leg is gated
      const gate = await c.as('hanse', 'anna', 'POST', '/api/policies', {
        name: 'Agent e-mails need approval',
        effect: 'require_approval',
        cedar: 'permit(principal is Agent, action == Action::"email.send_email", resource);',
      });
      expect(gate.status).toBe(200);
      const ok = await c.as('hanse', 'ben', 'POST', `/api/agents/${investigator()}/publish`, {});
      expect(ok.status).toBe(200);
      expect(ok.body.capabilities).toMatchObject({ ruleOfTwo: true, gated: ['email.send_email'], ungated: [] });
      await c.as('hanse', 'anna', 'PATCH', '/api/governance/settings', { capabilityPolicy: 'warn' });
    });
  });

  describe('spend scopes (control the spend)', () => {
    const startManifest = async (text = MANIFEST_CLEAN) => {
      // Distinct deliveries: identical bytes with an identical timestamp are rejected as a replay (409).
      c.clock.advance(1_000);
      const r = await c.hook(c.seed.hanse.endpoints.manifest, { filename: 'm.txt', text });
      expect(r.status).toBe(202);
      await c.drain();
      return r.body.runId as string;
    };

    it('a workspace budget stops model calls for that team only, before any provider call', async () => {
      const ocean = c.seed.hanse.workspaces.ocean;
      expect((await c.as('hanse', 'ben', 'PATCH', `/api/workspaces/${ocean}/budget`, { monthlyModelBudgetUsd: 0 })).status).toBe(403);
      expect((await c.as('hanse', 'anna', 'PATCH', `/api/workspaces/${ocean}/budget`, { monthlyModelBudgetUsd: 0 })).status).toBe(200);
      const before = c.p.demoModel!.calls;
      const r = await runOf(await startManifest());
      expect(r.status).toBe('failed');
      expect(r.error.code).toBe('BUDGET_EXCEEDED');
      expect(r.error.message).toContain('workspace "Ocean Import"');
      expect(c.p.demoModel!.calls).toBe(before);
      await c.as('hanse', 'anna', 'PATCH', `/api/workspaces/${ocean}/budget`, { monthlyModelBudgetUsd: null });
    });

    it('a per-run cap stops one run once its own model spend reaches the cap', async () => {
      expect((await c.as('hanse', 'anna', 'PATCH', '/api/governance/settings', { maxRunCostUsd: 0.000001 })).status).toBe(200);
      const before = c.p.demoModel!.calls;
      const r = await runOf(await startManifest(MANIFEST_DISCREPANCY)); // extraction, then the investigator agent
      expect(r.status).toBe('failed');
      expect(r.error.code).toBe('BUDGET_EXCEEDED');
      expect(r.error.message).toMatch(/run [0-9a-f]{8} \(cap USD 0.000001 per run\)/);
      expect(c.p.demoModel!.calls).toBe(before + 1); // the first call ran; the next one was refused
      await c.as('hanse', 'anna', 'PATCH', '/api/governance/settings', { maxRunCostUsd: null });
      // without the cap the discrepancy run reaches the investigator agent (its tool calls feed the review below)
      const after = await runOf(await startManifest(MANIFEST_DISCREPANCY));
      expect(after.status).not.toBe('failed');
    });
  });

  describe('review (close the loop)', () => {
    it('reports per agent what is granted, used, refused and spent, and is limited to auditors', async () => {
      expect((await c.as('hanse', 'vic', 'GET', '/api/governance/review')).status).toBe(403);
      const review = (await c.as('hanse', 'anna', 'GET', '/api/governance/review')).body;
      expect(review.windowDays).toBe(30);
      const inv = review.agents.find((a: any) => a.id === c.seed.hanse.agents.investigator);
      expect(inv.granted).toEqual(['tms.get_shipment', 'email.send_email']);
      expect(inv.used.map((u: any) => u.toolRef)).toContain('tms.get_shipment');
      expect(inv.unused).toEqual(['email.send_email']);
      expect(inv.capabilities.ruleOfTwo).toBe(true);
      expect(review.recommendations).toContainEqual(expect.objectContaining({ kind: 'unused_grant', subject: 'Manifest Discrepancy Investigator' }));
      expect(review.egress).toContainEqual(expect.objectContaining({ action: 'egress.denied', destination: 'attacker@evil.example' }));
      expect(review.workspaces.map((w: any) => w.name)).toContain('Ocean Import');
    });
  });
});
