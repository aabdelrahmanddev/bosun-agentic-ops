import { beforeAll, describe, expect, it } from 'vitest';
import { setup, type Ctx } from './helpers';
import { MANIFEST_DISCREPANCY } from '../src/seed/fixtures';

describe('authorization (RBAC + ABAC + policy)', () => {
  let c: Ctx;
  beforeAll(async () => {
    c = await setup();
  });
  const ws = () => c.seed.hanse.workspaces;

  it('viewers can read but not change, run, publish or approve', async () => {
    expect((await c.as('hanse', 'vic', 'GET', '/api/workflows')).status).toBe(200);
    expect((await c.as('hanse', 'vic', 'POST', '/api/workflows', { workspaceId: ws().ocean, name: 'Viewer workflow' })).status).toBe(403);
    expect((await c.as('hanse', 'vic', 'POST', '/api/agents', { workspaceId: ws().ocean, spec: { name: 'x', instructions: 'y' } })).status).toBe(403);
    expect((await c.as('hanse', 'vic', 'POST', `/api/workflows/${c.seed.hanse.workflows.manifest}/publish`, {})).status).toBe(403);
    expect((await c.as('hanse', 'vic', 'POST', `/api/workflows/${c.seed.hanse.workflows.manifest}/run`, {})).status).toBe(403);
    expect((await c.as('hanse', 'vic', 'POST', '/api/connections', { connectorId: 'email', name: 'x2', credential: { apiKey: 'k' } })).status).toBe(403);
  });

  it('operators run published workflows but cannot edit or publish them', async () => {
    const run = await c.as('hanse', 'dev', 'POST', `/api/workflows/${c.seed.hanse.workflows.notify}/run`, { payload: { to: 'a@b.example', subject: 's', body: 'b' } });
    expect(run.status).toBe(200);
    expect((await c.as('hanse', 'dev', 'PUT', `/api/workflows/${c.seed.hanse.workflows.notify}`, { name: 'renamed' })).status).toBe(403);
    expect((await c.as('hanse', 'dev', 'POST', `/api/workflows/${c.seed.hanse.workflows.notify}/publish`, {})).status).toBe(403);
  });

  it('workspace-scoped roles apply only in their workspace', async () => {
    const spec = { name: 'Scoped agent', instructions: 'Help.' };
    expect((await c.as('hanse', 'ben', 'POST', '/api/agents', { workspaceId: ws().ocean, spec })).status).toBe(200);
    expect((await c.as('hanse', 'ben', 'POST', '/api/agents', { workspaceId: ws().air, spec })).status).toBe(403);
  });

  it('separation of duties: whoever started a run cannot approve its review', async () => {
    const start = await c.as('hanse', 'anna', 'POST', `/api/workflows/${c.seed.hanse.workflows.manifest}/run`, { payload: { filename: 'm.txt', text: MANIFEST_DISCREPANCY } });
    expect(start.status).toBe(200);
    await c.drain();
    const run = (await c.as('hanse', 'anna', 'GET', `/api/runs/${start.body.runId}`)).body;
    const approval = run.approvals[0];
    const own = await c.as('hanse', 'anna', 'POST', `/api/approvals/${approval.id}/decision`, { decision: 'approved' });
    expect(own.status).toBe(403);
    expect(own.body.error.message).toMatch(/separation of duties/);
    expect((await c.as('hanse', 'vic', 'POST', `/api/approvals/${approval.id}/decision`, { decision: 'approved' })).status).toBe(403);
    expect((await c.as('hanse', 'carla', 'POST', `/api/approvals/${approval.id}/decision`, { decision: 'approved' })).status).toBe(200);
  });

  it('invitations cannot escalate privileges', async () => {
    expect((await c.as('hanse', 'ben', 'POST', '/api/members/invite', { email: 'x@hanse.example', role: 'viewer' })).status).toBe(403);
    const inv = await c.as('hanse', 'anna', 'POST', '/api/members/invite', { email: 'admin2@hanse.example', role: 'org_admin' });
    expect(inv.status).toBe(200);
    const acc = await c.app.inject({ method: 'POST', url: '/api/invitations/accept', payload: { token: inv.body.token, displayName: 'Second Admin' } });
    expect(acc.statusCode).toBe(200);
    const adminToken = acc.json().token;
    expect((await c.api(adminToken, 'POST', '/api/members/invite', { email: 'boss@hanse.example', role: 'org_owner' })).status).toBe(403);
    expect((await c.api(adminToken, 'POST', '/api/members/invite', { email: 'appr@hanse.example', role: 'approver' })).status).toBe(200);
    // an invitation token works once
    expect((await c.app.inject({ method: 'POST', url: '/api/invitations/accept', payload: { token: inv.body.token, displayName: 'Again' } })).statusCode).toBe(404);
  });

  it('policy simulation shows default deny, approval and hard deny', async () => {
    const sim = (b: unknown) => c.as('northwind', 'olivia', 'POST', '/api/policies/simulate', b);
    expect((await sim({ principalType: 'Agent', toolRef: 'crm.find_customer', input: { email: 'a@b.c' } })).body.effect).toBe('allow');
    expect((await sim({ principalType: 'Agent', toolRef: 'crm.create_note', input: { customerId: 'C', text: 't' } })).body.effect).toBe('deny'); // no rule grants agents CRM writes
    expect((await sim({ principalType: 'Agent', toolRef: 'billing.issue_refund', input: { customerId: 'C', orderRef: 'O', amountCents: 2000, reason: 'r' } })).body.effect).toBe('require_approval'); // platform baseline
    expect((await sim({ principalType: 'WorkflowRun', toolRef: 'billing.issue_refund', input: { customerId: 'C', orderRef: 'O', amountCents: 2000, reason: 'r' } })).body.effect).toBe('deny'); // workflows have no billing grant
    expect((await sim({ principalType: 'Agent', toolRef: 'billing.issue_refund', input: { customerId: 'C', orderRef: 'O', amountCents: 600000, reason: 'r' } })).body.effect).toBe('deny');
  });

  it('only policy managers change policies, and invalid Cedar is rejected', async () => {
    const rule = { name: 'Agents may add CRM notes', effect: 'allow', cedar: 'permit(principal is Agent, action == Action::"crm.create_note", resource);' };
    expect((await c.as('northwind', 'sam', 'POST', '/api/policies', rule)).status).toBe(403);
    expect((await c.as('northwind', 'olivia', 'POST', '/api/policies', { ...rule, cedar: 'permit(principal, action, resource' })).status).toBe(422);
    expect((await c.as('northwind', 'olivia', 'POST', '/api/policies', { ...rule, effect: 'deny' })).status).toBe(422); // permit text with a deny effect
    expect((await c.as('northwind', 'olivia', 'POST', '/api/policies', rule)).status).toBe(200);
    const sim = await c.as('northwind', 'olivia', 'POST', '/api/policies/simulate', { principalType: 'Agent', toolRef: 'crm.create_note', input: { customerId: 'C', text: 't' } });
    expect(sim.body.effect).toBe('allow');
  });

  it('publishing validates references; drafts never reach production', async () => {
    const owner = await c.principal('hanse', 'anna');
    const draftAgent = await c.p.agents.create(owner, { workspaceId: ws().ocean, spec: { name: 'Unpublished', instructions: 'x' } });
    const wf = await c.as('hanse', 'anna', 'POST', '/api/workflows', {
      workspaceId: ws().ocean,
      name: 'Broken refs',
      definition: {
        schemaVersion: 1,
        nodes: [
          { id: 'start', type: 'trigger.manual', name: 'Start', config: {} },
          { id: 'a', type: 'ai.agent', name: 'Agent', config: { agentId: draftAgent.id, input: {} } },
          { id: 'b', type: 'integration.action', name: 'Act', config: { connection: 'erp', action: 'x', input: {} } },
          { id: 'c', type: 'flow.subworkflow', name: 'Self', config: { workflowId: '00000000-0000-4000-8000-000000000000' } },
        ],
        edges: [
          { id: 'e1', source: 'start', target: 'a' },
          { id: 'e2', source: 'a', target: 'b' },
          { id: 'e3', source: 'b', target: 'c' },
        ],
      },
    });
    const pub = await c.as('hanse', 'anna', 'POST', `/api/workflows/${wf.body.id}/publish`, {});
    expect(pub.status).toBe(422);
    const msgs = pub.body.error.details.map((i: any) => i.message).join(' | ');
    expect(msgs).toMatch(/no published version/);
    expect(msgs).toMatch(/no connection named "erp"/);
    expect(msgs).toMatch(/not found/);
    const run = await c.as('hanse', 'anna', 'POST', `/api/workflows/${wf.body.id}/run`, {});
    expect(run.status).toBe(409); // never published
    // agent publish also validates tool references
    const bad = await c.as('hanse', 'anna', 'POST', '/api/agents', { workspaceId: ws().ocean, spec: { name: 'Bad tools', instructions: 'x', tools: ['erp.post_invoice'] } });
    expect((await c.as('hanse', 'anna', 'POST', `/api/agents/${bad.body.id}/publish`, {})).status).toBe(422);
  });

  it('plan restrictions: a regulated tenant cannot use generic HTTP nodes', async () => {
    const signup = await c.app.inject({ method: 'POST', url: '/api/signup', payload: { organizationName: 'Zoll Bank AG', slug: 'zoll-bank', email: 'cio@zoll.example', displayName: 'CIO', plan: 'regulated' } });
    expect(signup.statusCode).toBe(200);
    const token = signup.json().token;
    const me = await c.api(token, 'GET', '/api/me');
    expect(me.body.tenant.isolationTier).toBe('silo');
    const wf = await c.api(token, 'POST', '/api/workflows', {
      workspaceId: me.body.workspaces[0].id,
      name: 'HTTP',
      definition: {
        schemaVersion: 1,
        nodes: [
          { id: 'start', type: 'trigger.manual', name: 'Start', config: {} },
          { id: 'call', type: 'integration.http', name: 'Call', config: { connection: 'api', method: 'GET', path: '/x' } },
        ],
        edges: [{ id: 'e1', source: 'start', target: 'call' }],
      },
    });
    const v = await c.api(token, 'POST', `/api/workflows/${wf.body.id}/validate`, {});
    expect(v.body.issues.map((i: any) => i.code)).toContain('NODE_TYPE_DISABLED');
  });

  it('versions are immutable; rollback publishes the old definition as a new version; runs pin their version', async () => {
    const owner = await c.principal('hanse', 'anna');
    const agentId = c.seed.hanse.agents.investigator;
    const v1 = (await c.p.agents.get(owner, agentId)).versions.at(-1);
    const draft = (await c.p.agents.get(owner, agentId)).draftSpec;
    await c.p.agents.update(owner, agentId, { ...draft, instructions: 'v2 instructions' });
    const v2 = await c.p.agents.publish(owner, agentId, 'v2');
    expect(v2.version).toBe(2);
    const rb = await c.p.agents.rollback(owner, agentId, 1);
    expect(rb.version).toBe(3);
    const v3 = await c.p.agents.loadVersion(c.seed.hanse.tenantId, agentId, 3);
    expect(v3.spec.instructions).toBe(draft.instructions);
    expect(v1!.version).toBe(1);
    // the manifest workflow still pins agent v1 until it is republished
    const wf = await c.p.workflows.getVersion(owner, c.seed.hanse.workflows.manifest, 1);
    expect(wf.plan.pins.agents[agentId].version).toBe(1);
  });
});
