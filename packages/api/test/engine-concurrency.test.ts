import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkflowEngine } from '../src/services/engine';
import { setup, type Ctx } from './helpers';

/**
 * Two workers must never advance the same run at the same time, even when the run has several due work items
 * (e.g. an approval decision and a timer firing together).
 */
describe('engine: one live lease per run', () => {
  let c: Ctx;
  beforeAll(async () => {
    c = await setup();
  });
  afterAll(async () => {
    await c.p.close();
  });

  it('a second worker does not claim another item of a run that is already leased', async () => {
    const tenantId = c.seed.hanse.tenantId;
    const { runId } = await c.p.engine.startRun({
      tenantId,
      workflowId: c.seed.hanse.workflows.notify,
      triggerType: 'manual',
      payload: { to: 'logistics@bergmann.example', subject: 'x', body: 'y' }, // an allow-listed recipient (egress rules, ADR-0036)
    });
    // a second due item for the same run
    await c.p.db.system((q) => q.q('insert into work_items (tenant_id, run_id, available_at) values ($1, $2, $3)', [tenantId, runId, c.clock.now()]));
    const other = new WorkflowEngine(c.p);
    const [a, b] = await Promise.all([c.p.engine.tick(), other.tick()]);
    expect(a + b).toBe(1);
    await c.drain();
    const run = await c.p.db.tenant(tenantId, (q) => q.one('select status from workflow_runs where id = $1', [runId]));
    expect(run?.status).toBe('succeeded');
    const sent = await c.p.db.tenant(tenantId, (q) => q.q("select count(*)::int as n from tool_invocations where tool_ref = 'email.send_email' and idempotency_key like $1", [`${runId}:%`]));
    expect(sent[0].n).toBe(1);
  });
});
