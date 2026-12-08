import { beforeAll, describe, expect, it } from 'vitest';
import { LocalSecretStore } from '../src/services/infra';
import { setup, type Ctx } from './helpers';
import { EMAIL_REFUND, MANIFEST_DISCREPANCY } from '../src/seed/fixtures';

/**
 * Tenant isolation. Two layers are tested separately:
 *  1. API/service layer: a Northwind identity can never read or act on Hanse resources (404, not 403: existence is not leaked);
 *  2. database layer: even a buggy query running in Northwind's context cannot see or write Hanse rows (RLS).
 */
describe('tenant isolation', () => {
  let c: Ctx;
  let hanseRun: string;
  let northwindRun: string;
  beforeAll(async () => {
    c = await setup();
    hanseRun = (await c.hook(c.seed.hanse.endpoints.manifest, { filename: 'm.txt', text: MANIFEST_DISCREPANCY })).body.runId;
    northwindRun = (await c.hook(c.seed.northwind.endpoints.email, EMAIL_REFUND)).body.runId;
    await c.drain();
  });

  describe('API layer', () => {
    it('cannot read another tenant\'s agents, workflows, runs, approvals, agent runs or documents', async () => {
      const h = c.seed.hanse;
      const hRun = (await c.as('hanse', 'anna', 'GET', `/api/runs/${hanseRun}`)).body;
      const hApproval = hRun.approvals[0].id;
      const hAgentRun = hRun.agentRuns[0].id;
      const hDoc = hRun.nodeStates.store_manifest.output.documentId;
      for (const url of [
        `/api/agents/${h.agents.investigator}`,
        `/api/workflows/${h.workflows.manifest}`,
        `/api/runs/${hanseRun}`,
        `/api/approvals/${hApproval}`,
        `/api/agent-runs/${hAgentRun}`,
        `/api/documents/${hDoc}/content`,
      ]) {
        const r = await c.as('northwind', 'olivia', 'GET', url);
        expect(r.status, url).toBe(404);
      }
    });

    it('lists only own-tenant data', async () => {
      const lists = ['/api/agents', '/api/workflows', '/api/runs', '/api/approvals', '/api/connections', '/api/knowledge', '/api/documents', '/api/audit', '/api/agent-runs'];
      for (const url of lists) {
        const body = JSON.stringify((await c.as('northwind', 'olivia', 'GET', url)).body);
        expect(body, url).not.toMatch(/Hanse|Manifest|HF-SEA|hanse/);
      }
      const members = (await c.as('northwind', 'olivia', 'GET', '/api/members')).body.members.map((m: any) => m.email);
      expect(members).not.toContain('anna@hanse.example');
    });

    it('cannot act on another tenant\'s resources', async () => {
      const h = c.seed.hanse;
      const approval = (await c.as('hanse', 'anna', 'GET', `/api/runs/${hanseRun}`)).body.approvals[0].id;
      expect((await c.as('northwind', 'rita', 'POST', `/api/approvals/${approval}/decision`, { decision: 'approved' })).status).toBe(404);
      expect((await c.as('northwind', 'olivia', 'POST', `/api/workflows/${h.workflows.manifest}/run`, { payload: {} })).status).toBe(404);
      expect((await c.as('northwind', 'olivia', 'POST', `/api/agents/${h.agents.investigator}/run`, { input: 'x' })).status).toBe(404);
      expect((await c.as('northwind', 'olivia', 'POST', `/api/runs/${hanseRun}/cancel`)).status).toBe(404);
      expect((await c.as('northwind', 'olivia', 'PUT', `/api/workflows/${h.workflows.manifest}`, { name: 'pwned' })).status).toBe(404);
      // and the engine refuses to start a run for a workflow outside the tenant context
      await expect(c.p.engine.startRun({ tenantId: c.seed.northwind.tenantId, workflowId: h.workflows.manifest, triggerType: 'manual', payload: {} })).rejects.toThrow(/not found/);
    });

    it('a token cannot be pointed at a tenant the user does not belong to', async () => {
      const token = await c.token('northwind', 'olivia');
      const r = await c.api(token, 'GET', '/api/agents', undefined, { 'x-tenant-id': c.seed.hanse.tenantId });
      expect(r.status).toBe(403);
      const sw = await c.api(token, 'POST', '/api/auth/switch-tenant', { tenantId: c.seed.hanse.tenantId });
      expect(sw.status).toBe(403);
    });

    it('a user in two tenants (consultant) gets each tenant\'s role, never a union', async () => {
      const hanseToken = await c.token('hanse', 'mia');
      expect((await c.api(hanseToken, 'POST', '/api/workflows', { workspaceId: c.seed.hanse.workspaces.ocean, name: 'Mia wf' })).status).toBe(403); // viewer in Hanse
      const sw = await c.api(hanseToken, 'POST', '/api/auth/switch-tenant', { tenantId: c.seed.northwind.tenantId });
      expect(sw.status).toBe(200);
      const created = await c.api(sw.body.token, 'POST', '/api/workflows', { workspaceId: c.seed.northwind.workspaces.support, name: 'Mia wf' });
      expect(created.status).toBe(200); // workflow_builder in Northwind
      expect((await c.api(sw.body.token, 'GET', `/api/workflows/${c.seed.hanse.workflows.manifest}`)).status).toBe(404);
    });

    it('a suspended membership is effective immediately (role is not cached in the token)', async () => {
      const token = await c.token('hanse', 'vic');
      expect((await c.api(token, 'GET', '/api/agents')).status).toBe(200);
      expect((await c.as('hanse', 'anna', 'PATCH', `/api/members/${c.seed.hanse.users.vic}`, { status: 'suspended' })).status).toBe(200);
      expect((await c.api(token, 'GET', '/api/agents')).status).toBe(403);
      await c.as('hanse', 'anna', 'PATCH', `/api/members/${c.seed.hanse.users.vic}`, { status: 'active' });
    });

    it('a suspended organization is stopped at every entry point; its queued work waits and resumes on reinstatement', async () => {
      const nw = c.seed.northwind;
      const setStatus = (s: 'active' | 'suspended') => c.p.db.system((q) => q.q('update tenants set status = $2 where id = $1', [nw.tenantId, s]));
      const runStatus = async (id: string) => (await c.p.db.tenant(nw.tenantId, (q) => q.one<{ status: string }>('select status from workflow_runs where id = $1', [id])))!.status;
      const token = await c.token('northwind', 'olivia');
      await c.p.engine.idle();
      await setStatus('suspended');
      let runId: string;
      try {
        expect((await c.api(token, 'GET', '/api/agents')).status).toBe(403); // every user request
        expect((await c.hook(nw.endpoints.email, EMAIL_REFUND)).status).toBe(404); // inbound events
        // Work already queued for the tenant (e.g. by a schedule) is not claimed while the tenant is suspended.
        runId = (await c.p.engine.startRun({ tenantId: nw.tenantId, workflowId: nw.workflows.email, triggerType: 'schedule', payload: EMAIL_REFUND })).runId;
        await c.drain();
        expect(await runStatus(runId)).toBe('queued');
      } finally {
        await setStatus('active');
      }
      await c.drain();
      expect(await runStatus(runId!)).not.toBe('queued');
      expect((await c.api(token, 'GET', '/api/agents')).status).toBe(200);
    });
  });

  describe('database layer (row-level security)', () => {
    const tables = ['agents', 'agent_versions', 'workflows', 'workflow_versions', 'workflow_runs', 'node_runs', 'agent_runs', 'approvals', 'tool_invocations', 'documents', 'knowledge_docs', 'secrets', 'connections', 'policy_rules', 'audit_events', 'usage_events', 'webhook_endpoints', 'workspaces', 'memberships', 'work_items', 'egress_rules', 'governance_settings'];

    it('every tenant table returns only the current tenant\'s rows, even for an unfiltered select *', async () => {
      const nw = c.seed.northwind.tenantId;
      for (const t of tables) {
        const foreign = await c.p.db.tenant(nw, (q) => q.q(`select count(*)::int as n from ${t} where tenant_id <> $1`, [nw]));
        expect(foreign[0].n, t).toBe(0);
      }
      const visibleTenants = await c.p.db.tenant(nw, (q) => q.q('select id from tenants'));
      expect(visibleTenants.map((r) => r.id)).toEqual([nw]);
      const users = await c.p.db.tenant(nw, (q) => q.q('select email from users'));
      expect(users.map((u) => u.email)).not.toContain('anna@hanse.example');
    });

    it('rows cannot be written into another tenant', async () => {
      const nw = c.seed.northwind.tenantId;
      await expect(
        c.p.db.tenant(nw, (q) => q.q(`insert into knowledge_docs (tenant_id, title, body) values ($1, 'x', 'y')`, [c.seed.hanse.tenantId])),
      ).rejects.toThrow(/row-level security/);
      const updated = await c.p.db.tenant(nw, (q) => q.q(`update workflows set name = 'pwned' where id = $1 returning id`, [c.seed.hanse.workflows.manifest]));
      expect(updated).toHaveLength(0);
      const deleted = await c.p.db.tenant(nw, (q) => q.q(`delete from agents where id = $1 returning id`, [c.seed.hanse.agents.investigator]));
      expect(deleted).toHaveLength(0);
    });

    it('without a tenant context the application role sees nothing', async () => {
      const db = c.p.db as any;
      const rows = await db.pglite.transaction(async (tx: any) => {
        await tx.query('set local role app_user');
        return (await tx.query('select count(*)::int as n from workflows')).rows;
      });
      expect(rows[0].n).toBe(0);
    });

    it('the audit trail is append-only for the application role', async () => {
      const h = c.seed.hanse.tenantId;
      await expect(c.p.db.tenant(h, (q) => q.q(`update audit_events set action = 'tampered'`))).rejects.toThrow(/permission denied/);
      await expect(c.p.db.tenant(h, (q) => q.q(`delete from audit_events`))).rejects.toThrow(/permission denied/);
      await expect(c.p.db.tenant(h, (q) => q.q(`update tenant_limits set monthly_model_budget_usd = 99999`))).rejects.toThrow(/permission denied/);
    });
  });

  describe('credentials, documents, knowledge, context and tools', () => {
    it('a connection credential is unreadable from another tenant, even with the ciphertext in hand', async () => {
      const ref = await c.p.db.tenant(c.seed.hanse.tenantId, (q) => q.one(`select secret_ref from connections where name = 'tms'`));
      await expect(c.p.secrets.get(c.seed.northwind.tenantId, ref!.secret_ref)).rejects.toThrow(/not found/);
      const id = ref!.secret_ref.replace('local:', '');
      const blob = await c.p.db.system((q) => q.one('select ciphertext from secrets where id = $1', [id]));
      const store = c.p.secrets as LocalSecretStore;
      expect(() => store.tryDecryptAs(c.seed.northwind.tenantId, id, blob!.ciphertext)).toThrow();
      expect(store.tryDecryptAs(c.seed.hanse.tenantId, id, blob!.ciphertext).apiKey).toMatch(/^sbx_tms_/);
    });

    it('credentials never appear in API responses, run records, traces or audit logs', async () => {
      const keys: string[] = [];
      for (const t of ['hanse', 'northwind'] as const) {
        const refs = await c.p.db.tenant(c.seed[t].tenantId, (q) => q.q('select secret_ref from connections'));
        for (const r of refs) keys.push(...Object.values(await c.p.secrets.get(c.seed[t].tenantId, r.secret_ref)));
      }
      const dumps = [
        JSON.stringify((await c.as('hanse', 'anna', 'GET', `/api/runs/${hanseRun}`)).body),
        JSON.stringify((await c.as('northwind', 'olivia', 'GET', `/api/runs/${northwindRun}`)).body),
        JSON.stringify((await c.as('hanse', 'anna', 'GET', '/api/connections')).body),
        JSON.stringify((await c.as('hanse', 'anna', 'GET', '/api/audit?limit=1000')).body),
        JSON.stringify((await c.as('northwind', 'olivia', 'GET', '/api/audit?limit=1000')).body),
        JSON.stringify(await c.p.db.system((q) => q.q('select * from tool_invocations'))),
        JSON.stringify(await c.p.db.system((q) => q.q('select steps, input, output from agent_runs'))),
        JSON.stringify(await c.p.db.system((q) => q.q('select plan, node_states from workflow_runs'))),
      ];
      for (const k of keys) for (const d of dumps) expect(d.includes(k)).toBe(false);
    });

    it('object storage keys are confined to the tenant prefix', async () => {
      const doc = (await c.as('hanse', 'anna', 'GET', '/api/documents')).body[0];
      const key = await c.p.db.tenant(c.seed.hanse.tenantId, (q) => q.one('select storage_key from documents where id = $1', [doc.id]));
      expect(key!.storage_key.startsWith(`tenants/${c.seed.hanse.tenantId}/`)).toBe(true);
      await expect(c.p.storage.get(c.seed.northwind.tenantId, key!.storage_key)).rejects.toThrow(/outside tenant prefix/);
    });

    it('knowledge retrieval (agent context) only returns the tenant\'s own documents', async () => {
      const hanse = await c.p.context.retrieve(c.seed.hanse.tenantId, null, 'manifest weight tolerance refund', 5);
      const nw = await c.p.context.retrieve(c.seed.northwind.tenantId, null, 'manifest weight tolerance refund', 5);
      expect(hanse.length).toBeGreaterThan(0);
      expect(nw.length).toBeGreaterThan(0);
      expect(hanse.every((s) => !/refund policy/i.test(s.title))).toBe(true);
      expect(nw.every((s) => !/SOP-OPS/.test(s.title))).toBe(true);
    });

    it('tool calls resolve connections only inside the caller\'s tenant and reject principal/tenant mismatches', async () => {
      const call = {
        tenantId: c.seed.northwind.tenantId,
        principal: { type: 'WorkflowRun' as const, id: 'x', tenantId: c.seed.northwind.tenantId, label: 'test', attrs: {} },
        toolRef: 'tms.get_shipment',
        input: { shipmentRef: 'HF-SEA-10023' },
        idempotencyKey: 'iso-1',
        attribution: {},
      };
      expect((await c.p.tools.invoke(call)).status).toBe('denied'); // Northwind has no "tms" connection
      const spoofed = await c.p.tools.invoke({ ...call, tenantId: c.seed.hanse.tenantId, idempotencyKey: 'iso-2' });
      expect(spoofed).toMatchObject({ status: 'denied', reason: expect.stringMatching(/does not belong/) });
    });
  });
});
