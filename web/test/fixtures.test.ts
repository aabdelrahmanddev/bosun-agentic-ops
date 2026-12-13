import { type RouteName, routes } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import { SAMPLE_MANIFEST } from '../preview/fixtures/workflow.ts';
import { createFixtureTransport } from '../preview/fixtureTransport.ts';
import { createApiClient } from '../src/api/client.ts';
import type { Transport } from '../src/api/transport.ts';
import { fixtureWorkspace, startParkedRun } from './fixtureClock.ts';

/** The fixture transport behind a wrapper that notes which routes were answered successfully. */
function tracked() {
  let time = Date.UTC(2026, 11, 13, 9, 0, 0);
  const inner = createFixtureTransport({ now: () => time, tickMs: 1000, latencyMs: 0 });
  const answered = new Set<RouteName>();
  const transport: Transport = {
    request: async (request) => {
      const response = await inner.request(request);
      if (response.status === 200) {
        answered.add(request.route);
      }
      return response;
    },
  };
  return {
    // The client parses every answer with the route's response schema: a fixture that drifted fails here.
    api: createApiClient(transport),
    answered,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

describe('the preview fixtures', () => {
  it('answer every route of the contract in the shape of its response schema', async () => {
    const { api, answered, advance } = tracked();
    const name = 'manifest-discrepancy';

    // Session and Connect.
    const me = await api.call('me');
    expect(me.tenant.name).toBe('Hanse Freight');
    const { connections } = await api.call('listConnections', { query: { environment: 'test' } });
    const created = await api.call('createConnection', {
      body: { environment: 'test', connector: 'slack', displayName: 'Slack (sales)' },
    });
    expect(created.connection.status).toBe('pending');
    const tms = connections.find((connection) => connection.target === 'tms');
    if (tms === undefined) {
      throw new Error('The fixtures hold no TMS connection.');
    }
    const tested = await api.call('testConnection', {
      params: { connectionId: tms.connectionId },
      body: { tool: 'tms___getShipment', input: { reference: 'HF-SEA-10023' } },
    });
    expect(tested.ok).toBe(true);
    await api.call('listTools', { query: { environment: 'test' } });

    // Understand.
    const { elements } = await api.call('listOntologyElements');
    const proposed = elements.find((element) => element.review.state === 'proposed');
    if (proposed === undefined) {
      throw new Error('The fixtures hold no proposed element.');
    }
    const reviewed = await api.call('reviewOntologyElement', {
      body: { iri: proposed.iri, verdict: 'approve' },
    });
    expect(reviewed.element.review.state).toBe('approved');
    await api.call('listOntologyVersions');
    const published = await api.call('publishOntologyVersion');
    await api.call('promoteOntologyVersion', { params: { version: published.version.version } });
    await api.call('queryContext', {
      body: { environment: 'test', question: 'What applies to a weight discrepancy?', persona: 'ops-junior' },
    });

    // Describe.
    const drafted = await api.call('draftWorkflow', {
      body: { description: 'Handle carrier manifest discrepancies.' },
    });
    await api.call('listWorkflows');
    const saved = await api.call('createWorkflow', { body: drafted.draft });
    const version = { name, version: saved.version.version };
    await api.call('getWorkflow', { params: { name } });
    await api.call('getWorkflowVersion', { params: version });
    await api.call('updateWorkflowVersion', { params: version, body: drafted.draft });
    const compiled = await api.call('compileWorkflowVersion', { params: version });
    expect(compiled.ok).toBe(true);
    await api.call('getBundle', { params: version });
    await api.call('startEvaluation', { params: version });
    advance(60_000);
    const { evaluations } = await api.call('listEvaluations', { params: version });
    expect(evaluations[0]?.status).toBe('passed');
    await api.call('promoteWorkflowVersion', { params: version, body: { to: 'test' } });

    // Govern.
    await api.call('listPolicies');
    const { variants } = await api.call('listPolicyVariants');
    const variant = variants[0];
    if (variant === undefined) {
      throw new Error('The fixtures hold no policy variant.');
    }
    await api.call('selectPolicyVariant', {
      body: {
        tool: variant.tool,
        variantId: variant.variantId,
        reportShownRef: variant.verificationReportRef,
      },
    });
    const { pipeline } = await api.call('draftCustomPolicy', {
      body: { sentence: 'Never lower a weight without an approval.', tools: ['tms___correctWeight'] },
    });
    advance(10_000);
    const settled = await api.call('getCustomPolicy', { params: { pipelineId: pipeline.pipelineId } });
    expect(settled.pipeline.state).toBe('awaiting_confirmation');
    const confirmed = await api.call('confirmCustomPolicy', { params: { pipelineId: pipeline.pipelineId } });
    expect(confirmed.policy?.assurance).toBe('analysed');

    // Run and approvals.
    const { run } = await api.call('startRun', {
      body: { environment: 'test', workflow: name, input: SAMPLE_MANIFEST },
    });
    advance(60_000);
    await api.call('listRuns', { query: { environment: 'test' } });
    await api.call('getRun', { params: { runId: run.runId } });
    await api.call('listRunEvents', { params: { runId: run.runId }, query: {} });
    await api.call('listDecisions', { query: { environment: 'test', runId: run.runId } });
    const { approvals } = await api.call('listApprovals', { query: { state: 'pending' } });
    const approvalId = approvals[0]?.approvalId;
    if (approvalId === undefined) {
      throw new Error('The scripted run did not ask for an approval.');
    }
    await api.call('getApproval', { params: { approvalId } });
    await api.call('decideApproval', {
      params: { approvalId },
      body: { verdict: 'approve', reason: 'Three fees.' },
    });
    const second = await api.call('startRun', {
      body: { environment: 'test', workflow: name, input: SAMPLE_MANIFEST },
    });
    const cancelled = await api.call('cancelRun', {
      params: { runId: second.run.runId },
      body: { reason: 'Started twice.' },
    });
    expect(cancelled.run.status).toBe('cancelled');

    // Learn.
    advance(60_000);
    await api.call('getRunTrace', { params: { runId: run.runId } });
    await api.call('getRunCost', { params: { runId: run.runId } });
    const audit = await api.call('verifyRunAudit', { params: { runId: run.runId } });
    expect(audit.verified).toBe(true);
    const { proposals } = await api.call('listImprovements');
    const proposalId = proposals[0]?.proposalId;
    if (proposalId === undefined) {
      throw new Error('The fixtures hold no improvement proposal.');
    }
    await api.call('decideImprovement', { params: { proposalId }, body: { verdict: 'accept' } });

    expect([...answered].sort()).toEqual(Object.keys(routes).sort());
  });

  it('use the demo’s fictional company and people', async () => {
    const { api } = fixtureWorkspace();
    const me = await api.call('me');
    expect(me.membership.displayName).toBe('Carla Jensen');
    expect(me.membership.attributes.approvalLimitMinor).toBe(100_000);
    const { runs } = await api.call('listRuns', { query: { status: 'completed' } });
    expect(runs).toHaveLength(1);
  });

  it('refuse a workflow whose agent holds a monetary tool', async () => {
    const { api } = fixtureWorkspace();
    const { draft } = await api.call('draftWorkflow', { body: { description: 'Anything.' } });
    const [first, ...rest] = draft.spec.agents;
    if (first === undefined) {
      throw new Error('The drafted workflow has no agent.');
    }
    const saved = await api.call('createWorkflow', {
      body: {
        ...draft,
        spec: { ...draft.spec, agents: [{ ...first, tools: ['tms___postCharge'] }, ...rest] },
      },
    });
    expect(saved.issues).toContainEqual(
      expect.objectContaining({
        severity: 'error',
        code: 'agent_holds_monetary_tool',
        path: ['agents', 0, 'tools', 0],
      }),
    );
  });

  it('show less to a persona without access, and say what was withheld', async () => {
    const { api } = fixtureWorkspace();
    const question = 'What applies to a weight discrepancy for Baltic Timber?';
    const lead = await api.call('queryContext', {
      body: { environment: 'test', question, persona: 'ops-lead' },
    });
    const junior = await api.call('queryContext', {
      body: { environment: 'test', question, persona: 'ops-junior' },
    });
    expect(lead.withheld).toEqual([]);
    expect(lead.citations).toHaveLength(3);
    expect(junior.citations).toHaveLength(2);
    expect(junior.withheld).toContain('customer_terms.fee_waiver_pct');
  });

  it('refuse a custom rule above the ceiling, with the call that breaks it', async () => {
    const workspace = fixtureWorkspace();
    const { pipeline } = await workspace.api.call('draftCustomPolicy', {
      body: { sentence: 'Allow re-weigh fees up to €5,000 per call.', tools: ['tms___postCharge'] },
    });
    expect(pipeline.state).toBe('drafted');
    workspace.advance(10_000);
    const settled = await workspace.api.call('getCustomPolicy', {
      params: { pipelineId: pipeline.pipelineId },
    });
    expect(settled.pipeline.state).toBe('blocked');
    const check = settled.pipeline.proof?.checks[0];
    expect(check).toMatchObject({ check: 'within_ceiling', outcome: 'failed' });
    expect(check?.counterexample?.explanation).toContain('€3,000');
  });
});

describe('the scripted run (demo stage 7)', () => {
  const types = (events: readonly { type: string }[]) => events.map((event) => event.type);

  it('releases its events on the clock and parks at the third fee', async () => {
    const workspace = fixtureWorkspace();
    const { run } = await workspace.api.call('startRun', {
      body: { environment: 'test', workflow: 'manifest-discrepancy', input: SAMPLE_MANIFEST },
    });
    const early = await workspace.api.call('listRunEvents', { params: { runId: run.runId }, query: {} });
    expect(types(early.events)).toEqual(['run.started']);
    expect(early.complete).toBe(false);

    workspace.advance(3 * workspace.tickMs);
    const next = await workspace.api.call('listRunEvents', {
      params: { runId: run.runId },
      query: { after: early.lastSeq },
    });
    expect(next.events.map((event) => event.seq)).toEqual([1, 2, 3]);

    workspace.advance(120 * workspace.tickMs);
    const parked = await workspace.api.call('listRunEvents', { params: { runId: run.runId }, query: {} });
    expect(types(parked.events).slice(-3)).toEqual(['tool.called', 'approval.requested', 'run.parked']);
    expect(parked.complete).toBe(false);

    const fees = parked.events.filter(
      (event) => event.type === 'tool.called' && event.tool === 'tms___postCharge',
    );
    expect(fees.map((event) => event.type === 'tool.called' && [event.decision, event.outcome])).toEqual([
      ['allowed', 'succeeded'],
      ['allowed', 'succeeded'],
      ['denied', 'not_called'],
    ]);
    const summary = await workspace.api.call('getRun', { params: { runId: run.runId } });
    expect(summary.run.status).toBe('parked');

    const { decisions } = await workspace.api.call('listDecisions', {
      query: { environment: 'test', runId: run.runId, effect: 'deny' },
    });
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.reason).toContain('€540.00');
    expect(decisions[0]?.reason).toContain('€500.00');
  });

  it('continues after the approval: approved lane, a lost response reconciled, completion', async () => {
    const workspace = fixtureWorkspace();
    const { runId, approval } = await startParkedRun(workspace);
    expect(approval).toMatchObject({
      summary: 'Post re-weigh fee €180.00 for TCLU7719340 on HF-SEA-10023',
      amount: { amountMinor: 18_000, currency: 'EUR' },
      requiredRole: 'ops-approver',
    });

    await workspace.api.call('decideApproval', {
      params: { approvalId: approval.approvalId },
      body: { verdict: 'approve', reason: 'Three containers, three fees.' },
    });
    workspace.advance(120 * workspace.tickMs);
    const { events, complete } = await workspace.api.call('listRunEvents', { params: { runId }, query: {} });
    expect(complete).toBe(true);
    expect(events.map((event) => event.seq)).toEqual(events.map((_event, index) => index));

    const after = events.slice(events.findIndex((event) => event.type === 'approval.decided'));
    const calls = after.filter((event) => event.type === 'tool.called');
    expect(calls[0]).toMatchObject({
      tool: 'tms___postCharge',
      lane: 'approved',
      decision: 'allowed',
      ledgerState: 'COMMITTED',
    });
    expect(calls.slice(1, 4).map((event) => [event.tool, event.outcome, event.ledgerState])).toEqual([
      ['tms___correctWeight', 'unknown', 'RESERVED'],
      ['tms___findChange', 'succeeded', undefined],
      ['tms___correctWeight', 'replayed', 'COMMITTED'],
    ]);
    expect(types(after)).toContain('step.retried');
    expect(types(events).at(-1)).toBe('run.completed');

    const detail = await workspace.api.call('getApproval', { params: { approvalId: approval.approvalId } });
    expect(detail).toMatchObject({
      canDecide: false,
      decision: { verdict: 'approve' },
      approval: { state: 'approved' },
    });
    await expect(
      workspace.api.call('decideApproval', {
        params: { approvalId: approval.approvalId },
        body: { verdict: 'reject', reason: 'Late.' },
      }),
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it('undoes the posted fees and fails after a rejection', async () => {
    const workspace = fixtureWorkspace();
    const { runId, approval } = await startParkedRun(workspace);
    await workspace.api.call('decideApproval', {
      params: { approvalId: approval.approvalId },
      body: { verdict: 'reject', reason: 'The third container was not weighed.' },
    });
    workspace.advance(120 * workspace.tickMs);
    const { events, complete } = await workspace.api.call('listRunEvents', { params: { runId }, query: {} });
    expect(complete).toBe(true);
    expect(events.filter((event) => event.type === 'compensation.completed')).toHaveLength(2);
    expect(types(events).at(-1)).toBe('run.failed');
    const { run } = await workspace.api.call('getRun', { params: { runId } });
    expect(run.status).toBe('failed');
  });
});
