import { beforeEach, describe, expect, it } from 'vitest';
import { setup, type Ctx } from './helpers';
import { MANIFEST_CLEAN, MANIFEST_DISCREPANCY, INVESTIGATOR_SPEC } from '../src/seed/fixtures';

/**
 * Failure and degradation boundaries. Each test breaks one component and checks that the blast radius is what the
 * design says: retries where the failure is transient, fail-closed where it is a control, degrade where it is
 * optional context, and never a duplicated side effect.
 */
describe('failure boundaries', () => {
  let c: Ctx;
  beforeEach(async () => {
    c = await setup();
  });
  const startManifest = async (text: string) => {
    const r = await c.hook(c.seed.hanse.endpoints.manifest, { filename: 'm.txt', text });
    expect(r.status).toBe(202);
    await c.drain();
    return r.body.runId as string;
  };
  const run = async (id: string) => (await c.as('hanse', 'anna', 'GET', `/api/runs/${id}`)).body;
  const later = async (ms = 10 * 60_000) => {
    c.clock.advance(ms);
    await c.drain();
  };

  it('workflow engine: a worker crash after a side effect is recovered without duplicating it', async () => {
    c.p.faults.crashAfterNode = 'open_exception';
    const runId = await startManifest(MANIFEST_DISCREPANCY);
    let r = await run(runId);
    expect(r.nodeStates.open_exception.status).toBe('running'); // checkpointed before the call, never completed
    expect(c.sandbox('hanse', 'tms').exceptions).toHaveLength(1); // the TMS call did happen
    await later(61_000); // lease expires; another worker picks the run up
    r = await run(runId);
    expect(r.status).toBe('waiting');
    expect(r.nodeStates.open_exception.status).toBe('succeeded');
    expect(c.sandbox('hanse', 'tms').exceptions).toHaveLength(1); // replayed from the ledger, not re-executed
    const ledger = await c.p.db.tenant(c.seed.hanse.tenantId, (q) => q.q('select * from tool_invocations where idempotency_key = $1', [`${runId}:open_exception`]));
    expect(ledger).toHaveLength(1);
  });

  it('connector: transient failures are retried with backoff; the run completes', async () => {
    c.p.sandbox.injectFault('tms', 'get_shipment', 2, true);
    const runId = await startManifest(MANIFEST_CLEAN);
    let r = await run(runId);
    expect(r.status).toBe('waiting');
    expect(r.nodeStates.booking).toMatchObject({ status: 'pending', attempt: 1 });
    await later();
    await later();
    r = await run(runId);
    expect(r.status).toBe('succeeded');
    expect(r.nodeRuns.filter((n: any) => n.nodeId === 'booking').map((n: any) => n.status)).toEqual(['failed', 'failed', 'succeeded']);
  });

  it('connector: a permanent failure fails the run with the node and error recorded', async () => {
    const runId = await startManifest(MANIFEST_CLEAN.replace('HF-SEA-10024', 'HF-SEA-99999'));
    const r = await run(runId);
    expect(r.status).toBe('failed');
    expect(r.error).toMatchObject({ nodeId: 'booking', retryable: false });
    expect(r.error.message).toMatch(/not found/);
  });

  it('model gateway: falls back to another model when the preferred one is down', async () => {
    c.p.demoModel!.failing.add('demo-small');
    const runId = await startManifest(MANIFEST_CLEAN);
    expect((await run(runId)).status).toBe('succeeded');
    const usage = (await c.as('hanse', 'anna', 'GET', '/api/usage')).body;
    expect(usage.byModel.map((m: any) => m.model)).toContain('demo-large');
  });

  it('model gateway: when every model is down, nodes retry, then fail cleanly; recovery resumes the run', async () => {
    c.p.demoModel!.failing.add('*');
    const failing = await startManifest(MANIFEST_CLEAN);
    expect((await run(failing)).nodeStates.extract.status).toBe('pending');
    await later();
    await later();
    const r = await run(failing);
    expect(r.status).toBe('failed');
    expect(r.error).toMatchObject({ code: 'MODEL_UNAVAILABLE', nodeId: 'extract' });

    const recovering = await startManifest(MANIFEST_CLEAN);
    c.p.demoModel!.failing.clear();
    await later(); // breaker cooldown passed, retry succeeds
    expect((await run(recovering)).status).toBe('succeeded');
  });

  it('agent runtime: a failed agent run is recorded and isolated; it does not take anything else down', async () => {
    c.p.demoModel!.failing.add('*');
    const res = await c.as('hanse', 'anna', 'POST', `/api/agents/${c.seed.hanse.agents.investigator}/run`, { input: { shipmentRef: 'HF-SEA-10023' } });
    expect(res.status).toBe(200);
    expect(res.body.result).toMatchObject({ status: 'failed', error: { code: 'MODEL_UNAVAILABLE', retryable: true } });
    const stored = (await c.as('hanse', 'anna', 'GET', `/api/agent-runs/${res.body.agentRunId}`)).body;
    expect(stored.status).toBe('failed');
    c.p.demoModel!.failing.clear();
    expect((await c.as('hanse', 'anna', 'GET', '/api/workflows')).status).toBe(200);
  });

  it('policy service down: every tool call is denied (fail closed), even reads', async () => {
    c.p.faults.policyStoreDown = true;
    const runId = await startManifest(MANIFEST_CLEAN);
    const r = await run(runId);
    expect(r.status).toBe('failed');
    expect(r.error).toMatchObject({ code: 'POLICY_DENIED', nodeId: 'booking' });
    expect(r.error.message).toMatch(/failing closed/);
    expect(c.sandbox('hanse', 'tms').calls).toBe(0);
  });

  it('secret store down: nothing reaches the external system; the node retries and the run completes once it is back', async () => {
    c.p.faults.secretStoreDown = true;
    const runId = await startManifest(MANIFEST_CLEAN);
    let r = await run(runId);
    expect(c.sandbox('hanse', 'tms').calls).toBe(0);
    expect(r.status).not.toBe('failed');
    expect(r.nodeStates.booking.status).toBe('pending'); // parked with a retry timer, not failed
    const audit = (await c.as('hanse', 'anna', 'GET', '/api/audit')).body;
    expect(audit.some((e: any) => e.action === 'tool.failed' && e.details?.code === 'CREDENTIALS_UNAVAILABLE')).toBe(true);

    c.p.faults.secretStoreDown = false;
    await later();
    r = await run(runId);
    expect(r.status).toBe('succeeded');
    expect(c.sandbox('hanse', 'tms').calls).toBeGreaterThan(0);
  });

  it('context retrieval down: the agent degrades and says so; a knowledge-required agent fails instead', async () => {
    c.p.faults.contextDown = true;
    const ok = await c.as('hanse', 'anna', 'POST', `/api/agents/${c.seed.hanse.agents.investigator}/run`, { input: { shipmentRef: 'HF-SEA-10023', manifest: { totalGrossWeightKg: 19700, totalPieces: 42 }, issues: [] } });
    expect(ok.body.result.status).toBe('completed');
    expect(ok.body.result.contextDegraded).toBe(true);

    const owner = await c.principal('hanse', 'anna');
    const strict = await c.p.agents.create(owner, { workspaceId: c.seed.hanse.workspaces.ocean, spec: { ...INVESTIGATOR_SPEC, name: 'Strict investigator', knowledge: { enabled: true, required: true, topK: 3, tags: ['sop'] } } });
    await c.p.agents.publish(owner, strict.id);
    const fail = await c.as('hanse', 'anna', 'POST', `/api/agents/${strict.id}/run`, { input: { shipmentRef: 'HF-SEA-10023' } });
    expect(fail.body.result).toMatchObject({ status: 'failed', error: { code: 'CONTEXT_UNAVAILABLE' } });
  });

  it('quota: run admission returns 429 with Retry-After once the tenant rate is exhausted; other tenants are unaffected', async () => {
    await c.p.db.system((q) => q.q('update tenant_limits set max_runs_per_minute = 2 where tenant_id = $1', [c.seed.hanse.tenantId]));
    const ep = c.seed.hanse.endpoints.manifest;
    expect((await c.hook(ep, { filename: 'a', text: MANIFEST_CLEAN })).status).toBe(202);
    expect((await c.hook(ep, { filename: 'b', text: MANIFEST_CLEAN })).status).toBe(202);
    const third = await c.app.inject({
      method: 'POST',
      url: `/api/workflows/${c.seed.hanse.workflows.manifest}/run`,
      headers: { authorization: `Bearer ${await c.token('hanse', 'anna')}` },
      payload: { payload: { filename: 'c', text: MANIFEST_CLEAN } },
    });
    expect(third.statusCode).toBe(429);
    expect(third.json().error.code).toBe('QUOTA_EXCEEDED');
    expect(third.headers['retry-after']).toBe('60');
    // noisy neighbour isolation: Northwind still runs
    expect((await c.hook(c.seed.northwind.endpoints.email, { from: 'a@b.example', subject: 'hello there', text: 'a question about pricing' })).status).toBe(202);
    c.clock.advance(61_000);
    expect((await c.hook(ep, { filename: 'd', text: MANIFEST_CLEAN })).status).toBe(202);
  });

  it('budget: a tenant over its monthly model budget cannot spend more; the node fails without retrying', async () => {
    await c.p.db.system((q) => q.q('update tenant_limits set monthly_model_budget_usd = 0 where tenant_id = $1', [c.seed.hanse.tenantId]));
    const before = c.p.demoModel!.calls;
    const runId = await startManifest(MANIFEST_CLEAN);
    const r = await run(runId);
    expect(r.status).toBe('failed');
    expect(r.error.code).toBe('BUDGET_EXCEEDED');
    expect(c.p.demoModel!.calls).toBe(before);
  });

  it('recursion: a workflow cannot re-enter its own call chain, and nesting depth is bounded', async () => {
    const wf = c.seed.hanse.workflows.notify;
    await expect(c.p.engine.startRun({ tenantId: c.seed.hanse.tenantId, workflowId: wf, triggerType: 'agent', payload: {}, callChain: [`workflow:${wf}`], depth: 1 })).rejects.toThrow(/call chain/);
    await expect(c.p.engine.startRun({ tenantId: c.seed.hanse.tenantId, workflowId: wf, triggerType: 'agent', payload: {}, depth: 99 })).rejects.toThrow(/depth/);
  });

  it('durable timers and cancellation: waiting costs nothing and a cancelled run releases its approvals', async () => {
    const owner = await c.principal('hanse', 'anna');
    const wf = await c.p.workflows.create(owner, {
      workspaceId: c.seed.hanse.workspaces.ocean,
      name: 'Wait then finish',
      definition: {
        schemaVersion: 1,
        nodes: [
          { id: 'start', type: 'trigger.manual', name: 'Start', config: {} },
          { id: 'pause', type: 'flow.wait', name: 'Wait 1h', config: { durationMs: 3_600_000 } },
          { id: 'done', type: 'logic.transform', name: 'Done', config: { mapping: { finished: true, at: '{{now()}}' } } },
        ],
        edges: [
          { id: 'e1', source: 'start', target: 'pause' },
          { id: 'e2', source: 'pause', target: 'done' },
        ],
      },
    });
    await c.p.workflows.publish(owner, wf.id);
    const started = await c.p.workflows.run(owner, wf.id, {});
    await c.drain();
    expect((await run(started.runId)).status).toBe('waiting');
    await later(30 * 60_000);
    expect((await run(started.runId)).status).toBe('waiting');
    await later(31 * 60_000);
    const done = await run(started.runId);
    expect(done.status).toBe('succeeded');
    expect(done.output.finished).toBe(true);

    const waiting = await startManifest(MANIFEST_DISCREPANCY);
    const approvalId = (await run(waiting)).approvals[0].id;
    expect((await c.as('hanse', 'anna', 'POST', `/api/runs/${waiting}/cancel`)).body.status).toBe('cancelled');
    expect((await c.as('hanse', 'carla', 'POST', `/api/approvals/${approvalId}/decision`, { decision: 'approved' })).status).toBe(409);
  });
});
