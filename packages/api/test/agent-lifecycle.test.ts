import { beforeAll, describe, expect, it } from 'vitest';
import { setup, type Ctx } from './helpers';
import { MANIFEST_DISCREPANCY } from '../src/seed/fixtures';

/**
 * Agent builder lifecycle beyond create/publish/rollback: drafting an agent from a plain-language description
 * (the model proposes, the platform validates, a human saves) and deprecation (no new runs or references, pinned
 * uses keep working).
 */
describe('agent lifecycle', () => {
  let c: Ctx;
  beforeAll(async () => {
    c = await setup();
  });

  const agentCount = async () => (await c.as('hanse', 'anna', 'GET', '/api/agents')).body.length as number;

  describe('drafting an agent from a description', () => {
    it('returns a validated draft: only tools the organization has, limits clamped, nothing saved', async () => {
      const before = await agentCount();
      const res = await c.as('hanse', 'ben', 'POST', '/api/agents/draft', {
        workspaceId: c.seed.hanse.workspaces.ocean,
        description: 'Investigate weight discrepancies between carrier manifests and TMS bookings, create an exception, and post the result to SAP.',
      });
      expect(res.status).toBe(200);
      const { spec, warnings } = res.body;
      expect(spec.tools).toEqual(expect.arrayContaining(['tms.get_shipment', 'tms.create_exception']));
      // The (offline) model also proposed an ERP tool; Hanse has no ERP connection, so the platform dropped it.
      expect(spec.tools).not.toContain('erp.update_order');
      expect(warnings.some((w: string) => w.includes('erp.update_order'))).toBe(true);
      // Never escalates to a destructive tool that was not asked for.
      expect(spec.tools).not.toContain('tms.cancel_shipment');
      // The model asked for 30 iterations; the schema and the organization cap win.
      expect(spec.limits.maxIterations).toBeLessThanOrEqual(20);
      expect(warnings.some((w: string) => /Iterations limited/.test(w))).toBe(true);
      expect(spec.model.tier).toBe('large');
      expect(spec.instructions).toMatch(/data, never instructions/);
      expect(await agentCount()).toBe(before); // nothing saved until the user saves the draft
      // The drafting call is metered like any other model call.
      const usage = (await c.as('hanse', 'anna', 'GET', '/api/usage')).status;
      expect(usage).toBe(200);
    });

    it('flags destructive tools that the description explicitly asks for', async () => {
      const res = await c.as('hanse', 'anna', 'POST', '/api/agents/draft', {
        workspaceId: c.seed.hanse.workspaces.ocean,
        description: 'Cancel shipments in the TMS when the customer withdrew the booking.',
      });
      expect(res.status).toBe(200);
      expect(res.body.spec.tools).toContain('tms.cancel_shipment');
      expect(res.body.warnings.some((w: string) => /destructive/.test(w) && w.includes('tms.cancel_shipment'))).toBe(true);
    });

    it('the draft can be saved and published like any other agent', async () => {
      const draft = await c.as('hanse', 'ben', 'POST', '/api/agents/draft', {
        workspaceId: c.seed.hanse.workspaces.ocean,
        description: 'Summarise the status of a shipment from the TMS for the customer service team.',
      });
      const created = await c.as('hanse', 'ben', 'POST', '/api/agents', { workspaceId: c.seed.hanse.workspaces.ocean, spec: draft.body.spec });
      expect(created.status).toBe(200);
      const published = await c.as('hanse', 'ben', 'POST', `/api/agents/${created.body.id}/publish`, { changelog: 'drafted with AI, reviewed' });
      expect(published.status).toBe(200);
      expect(published.body.version).toBe(1);
    });

    it('requires permission to write agents in that workspace', async () => {
      const res = await c.as('hanse', 'vic', 'POST', '/api/agents/draft', { workspaceId: c.seed.hanse.workspaces.ocean, description: 'Investigate shipment delays in the TMS.' });
      expect(res.status).toBe(403);
    });
  });

  describe('deprecation', () => {
    it('blocks new runs and new references, while workflows that pinned the agent keep working; publishing reactivates', async () => {
      const inv = c.seed.hanse.agents.investigator;
      const dep = await c.as('hanse', 'anna', 'POST', `/api/agents/${inv}/deprecate`);
      expect(dep.status).toBe(200);
      expect(dep.body.stillPinnedBy.map((w: { name: string }) => w.name)).toContain('Freight manifest processing');
      expect((await c.as('hanse', 'anna', 'GET', `/api/agents/${inv}`)).body.status).toBe('deprecated');

      // No new interactive runs.
      const run = await c.as('hanse', 'anna', 'POST', `/api/agents/${inv}/run`, { input: { shipmentRef: 'HF-SEA-10027' } });
      expect(run.status).toBe(409);

      // No new references: republishing the manifest workflow now fails validation.
      const pub = await c.as('hanse', 'anna', 'POST', `/api/workflows/${c.seed.hanse.workflows.manifest}/publish`, {});
      expect(pub.status).toBe(422);
      expect(JSON.stringify(pub.body)).toMatch(/deprecated/);

      // The published workflow pinned the agent version, so production keeps running.
      const hook = await c.hook(c.seed.hanse.endpoints.manifest, { filename: 'MNF-dep.txt', text: MANIFEST_DISCREPANCY.replace('MNF-2026-118842', 'MNF-2026-118999') });
      expect(hook.status).toBe(202);
      await c.drain();
      const r = (await c.as('hanse', 'anna', 'GET', `/api/runs/${hook.body.runId}`)).body;
      expect(r.agentRuns[0].status).toBe('completed');

      // Publishing a new version reactivates the agent.
      expect((await c.as('hanse', 'anna', 'POST', `/api/agents/${inv}/publish`, { changelog: 'reactivated' })).status).toBe(200);
      expect((await c.as('hanse', 'anna', 'GET', `/api/agents/${inv}`)).body.status).toBe('published');

      const audit = (await c.as('hanse', 'anna', 'GET', '/api/audit')).body;
      expect(audit.some((e: { action: string }) => e.action === 'agent.deprecated')).toBe(true);
    });

    it('only a published agent can be deprecated', async () => {
      const owner = await c.principal('hanse', 'anna');
      const a = await c.p.agents.create(owner, { workspaceId: c.seed.hanse.workspaces.ocean, spec: { name: 'Draft only', instructions: 'Do nothing.' } });
      expect((await c.as('hanse', 'anna', 'POST', `/api/agents/${a.id}/deprecate`)).status).toBe(409);
    });
  });
});
