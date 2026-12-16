import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type AnyRouteName,
  allRoutes,
  contextDocumentPrefix,
  RunIdSchema,
  stateMachineName,
  TenantIdSchema,
  WorkflowNameSchema,
} from '@bosun/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '../src/lib/ids.ts';
import { type CallInput, errorCode, ok, request } from './support/api.ts';
import { approvalMessage, envelope, queueMessage, RunScript, writeAuditChain } from './support/events.ts';
import { assets, createHarness, type Harness, manifestWorkflowDraft, SUBJECTS } from './support/harness.ts';

/**
 * One request per route of the contract's table, in the order of the demo (design §13.3): each valid request
 * must answer 200 with a body the route's response schema accepts, and each route with an input must answer an
 * invalid one with 400 and the error body. The last test fails when a route has no handler or no test here.
 */

const hanse = TenantIdSchema.parse('hanse');
const WORKFLOW = 'manifest-discrepancy';
const valid = new Set<AnyRouteName>();
const invalid = new Set<AnyRouteName>();
let h: Harness;

const state = {
  tmsConnection: '',
  pipelineId: '',
  policyId: '',
  variantId: '',
  variantTool: '',
  runId: '',
  secondRunId: '',
  approvalId: '',
  proposalId: '',
  sample: {} as Record<string, unknown>,
};

function call(person: string, name: AnyRouteName, input: CallInput = {}): Promise<unknown> {
  return ok(h, person, name, input, valid);
}

beforeAll(async () => {
  h = await createHarness();
}, 60_000);

afterAll(async () => {
  await h.close();
});

describe('session and connections', () => {
  it('me, resolveUsers', async () => {
    const me = allRoutes.me.response.parse(await call('carla', 'me'));
    expect(me.tenant.tenantId).toBe('hanse');
    expect(me.membership.roles).toContain('ops-approver');
    const users = allRoutes.resolveUsers.response.parse(
      await call('anna', 'resolveUsers', { query: { ids: `${SUBJECTS.carla},${SUBJECTS.nora}` } }),
    );
    // Nora belongs to Northwind: her id is not resolved for a Hanse member.
    expect(users.users.map((user) => user.displayName)).toEqual(['Carla Jensen']);
  });

  it('listConnectors, listConnections, createConnection, testConnection, listTools', async () => {
    const connectors = allRoutes.listConnectors.response.parse(await call('dev', 'listConnectors'));
    expect(connectors.connectors.map((connector) => connector.connector)).toContain('slack');
    const listed = allRoutes.listConnections.response.parse(
      await call('dev', 'listConnections', { query: { environment: 'test' } }),
    );
    const tms = listed.connections.find((connection) => connection.target === 'tms');
    expect(tms?.status).toBe('connected');
    state.tmsConnection = tms?.connectionId ?? '';
    for (const environment of ['test', 'prod'] as const) {
      const created = allRoutes.createConnection.response.parse(
        await call('anna', 'createConnection', {
          body: { environment, connector: 'slack', displayName: 'Slack' },
        }),
      );
      expect(created.consentUrl).toMatch(/^https:/);
      expect(created.connection.status).toBe('pending');
      expect(JSON.stringify(created)).not.toMatch(/secret/i);
      // The admin completes consent at the provider; creating the connection again finds the credential.
      h.ports.gateway.consented.add(`hanse/${environment}/slack`);
      const connected = allRoutes.createConnection.response.parse(
        await call('anna', 'createConnection', {
          body: { environment, connector: 'slack', displayName: 'Slack' },
        }),
      );
      expect(connected.connection.status).toBe('connected');
      expect(connected.connection.connectionId).toBe(created.connection.connectionId);
    }
    const tested = allRoutes.testConnection.response.parse(
      await call('anna', 'testConnection', {
        params: { connectionId: state.tmsConnection },
        body: { tool: 'tms___getShipment', input: { shipmentRef: 'HF-SEA-10023' } },
      }),
    );
    expect(tested.ok).toBe(true);
    expect(h.ports.gateway.calls.at(-1)?.tenantId).toBe('hanse');
    const tools = allRoutes.listTools.response.parse(
      await call('dev', 'listTools', { query: { environment: 'test' } }),
    );
    expect(tools.tools.map((tool) => tool.mcpName)).toContain('slack___postMessage');
  });
});

describe('understand', () => {
  it('draftOntologyIncrement, listOntologyElements, reviewOntologyElement', async () => {
    const text = readFileSync(
      join(assets.context, 'tenants', 'hanse', 'documents', 'reweigh-fee-policy-v2.md'),
      'utf8',
    );
    h.ports.objects.put(`${contextDocumentPrefix(hanse, 'test')}reweigh-fee-policy-v2.md`, text);
    h.ports.model.script('draft-ontology-increment', {
      elements: [
        {
          kind: 'rule',
          localName: 'ReweighFeeRuleV2',
          label: 'Re-weigh fee rule (v2.0)',
          description: 'A re-weigh fee of EUR 180 per container applies above a 5 % deviation.',
          statement: 'Charge EUR 180 per container when the measured weight deviates by more than 5 %.',
          appliesTo: ['ont:Container'],
          section: '3.1',
          sentence:
            'Hanse Freight charges a re-weigh fee of EUR 180 per container when the measured weight deviates from the declared weight by more than 5 %.',
        },
        // Invented evidence: the sentence is not in the document, so the proposal is dropped.
        {
          kind: 'entity',
          localName: 'Invented',
          label: 'Invented',
          description: 'x',
          section: '9',
          sentence: 'Not in the text.',
        },
      ],
    });
    const drafted = allRoutes.draftOntologyIncrement.response.parse(
      await call('erik', 'draftOntologyIncrement', {
        body: { environment: 'test', document: 'FIN-PO-007 v2.0' },
      }),
    );
    expect(drafted.elements.map((element) => element.iri)).toEqual(['hf:ReweighFeeRuleV2']);
    expect(drafted.modelId).toBe('test-model');
    expect(drafted.elements[0]?.provenance.document).toBe('FIN-PO-007 v2.0 §3.1');
    const listed = allRoutes.listOntologyElements.response.parse(
      await call('erik', 'listOntologyElements', { query: { state: 'proposed' } }),
    );
    expect(listed.elements).toHaveLength(1);
    const reviewed = allRoutes.reviewOntologyElement.response.parse(
      await call('erik', 'reviewOntologyElement', {
        body: {
          iri: 'hf:ReweighFeeRuleV2',
          verdict: 'approve',
          edit: {
            statement: 'Charge EUR 180 once per container per shipment when the deviation exceeds 5 %.',
          },
        },
      }),
    );
    expect(reviewed.element.review).toMatchObject({ state: 'approved', edited: true });
  });

  it('publishOntologyVersion, listOntologyVersions, promoteOntologyVersion', async () => {
    const published = allRoutes.publishOntologyVersion.response.parse(
      await call('erik', 'publishOntologyVersion'),
    );
    expect(published.version.ref).toBe('hf-ontology@12');
    expect(h.ports.context.published.at(-1)).toMatchObject({
      tenantId: 'hanse',
      environment: 'test',
      version: 12,
    });
    const versions = allRoutes.listOntologyVersions.response.parse(await call('dev', 'listOntologyVersions'));
    expect(versions.versions.map((version) => version.version)).toEqual([12, 11]);
    await call('erik', 'promoteOntologyVersion', { params: { version: 12 } });
    expect(h.ports.context.published.at(-1)).toMatchObject({ environment: 'prod', version: 12 });
  });

  it('listPersonas, queryContext', async () => {
    const personas = allRoutes.listPersonas.response.parse(await call('dev', 'listPersonas'));
    expect(personas.personas.map((persona) => persona.persona)).toContain('junior-operator');
    const answer = allRoutes.queryContext.response.parse(
      await call('dev', 'queryContext', {
        body: { environment: 'test', question: 'Does the re-weigh fee apply to HF-SEA-10023?' },
      }),
    );
    // The junior operator asks as their own persona and sees the commercial columns withheld.
    expect(answer.ref.persona).toBe('junior-operator');
    expect(answer.withheld.length).toBeGreaterThan(0);
  });
});

describe('describe and deploy', () => {
  it('draftWorkflow, createWorkflow, listWorkflows, getWorkflow, getWorkflowVersion', async () => {
    h.ports.model.script('draft-workflow', manifestWorkflowDraft('hf-ontology@12'));
    const drafted = allRoutes.draftWorkflow.response.parse(
      await call('ben', 'draftWorkflow', {
        body: { description: 'When a carrier manifest arrives, compare it with the booking.' },
      }),
    );
    expect(drafted.draft.spec.metadata.name).toBe(WORKFLOW);
    expect(drafted.modelId).toBe('test-model');
    const saved = allRoutes.createWorkflow.response.parse(
      await call('ben', 'createWorkflow', { body: drafted.draft }),
    );
    expect(saved.version.version).toBe(1);
    expect(saved.version.stage).toBe('draft');
    const workflows = allRoutes.listWorkflows.response.parse(await call('dev', 'listWorkflows'));
    expect(workflows.workflows.map((workflow) => workflow.name)).toEqual([WORKFLOW]);
    await call('dev', 'getWorkflow', { params: { name: WORKFLOW } });
    const version = allRoutes.getWorkflowVersion.response.parse(
      await call('dev', 'getWorkflowVersion', { params: { name: WORKFLOW, version: 1 } }),
    );
    expect(version.draft.spec.ontology).toBe('hf-ontology@12');
  });

  it('updateWorkflowVersion, getWorkflowVersionIssues, compileWorkflowVersion, getBundle', async () => {
    const draft = manifestWorkflowDraft('hf-ontology@12');
    await call('ben', 'updateWorkflowVersion', { params: { name: WORKFLOW, version: 1 }, body: draft });
    const issues = allRoutes.getWorkflowVersionIssues.response.parse(
      await call('dev', 'getWorkflowVersionIssues', { params: { name: WORKFLOW, version: 1 } }),
    );
    expect(issues.issues.filter((issue) => issue.severity === 'error')).toEqual([]);
    const compiled = allRoutes.compileWorkflowVersion.response.parse(
      await call('ben', 'compileWorkflowVersion', { params: { name: WORKFLOW, version: 1 } }),
    );
    expect(compiled.issues.filter((issue) => issue.severity === 'error')).toEqual([]);
    expect(compiled.ok).toBe(true);
    const bundle = allRoutes.getBundle.response.parse(
      await call('dev', 'getBundle', { params: { name: WORKFLOW, version: 1 } }),
    );
    expect(bundle.bundle.bundleHash).toBe(compiled.bundleHash);
    expect(bundle.bundle.signature).toBeDefined();
  });

  it('startEvaluation, listEvaluations, promoteWorkflowVersion', async () => {
    const evaluation = allRoutes.startEvaluation.response.parse(
      await call('ben', 'startEvaluation', { params: { name: WORKFLOW, version: 1 } }),
    );
    expect(evaluation.evaluation.status).toBe('passed');
    const evaluations = allRoutes.listEvaluations.response.parse(
      await call('dev', 'listEvaluations', { params: { name: WORKFLOW, version: 1 } }),
    );
    expect(evaluations.evaluations).toHaveLength(1);
    const promoted = allRoutes.promoteWorkflowVersion.response.parse(
      await call('ben', 'promoteWorkflowVersion', {
        params: { name: WORKFLOW, version: 1 },
        body: { to: 'test' },
      }),
    );
    expect(promoted.version.stage).toBe('test');
    expect(h.ports.stateMachines.deployed.at(-1)?.environment).toBe('test');
  });

  it('getWorkflowTrigger, createWorkflowHook', async () => {
    const trigger = allRoutes.getWorkflowTrigger.response.parse(
      await call('dev', 'getWorkflowTrigger', { params: { name: WORKFLOW }, query: { environment: 'test' } }),
    );
    expect(trigger.samplePayload).toBeDefined();
    state.sample = trigger.samplePayload ?? {};
    const hook = allRoutes.createWorkflowHook.response.parse(
      await call('ben', 'createWorkflowHook', { params: { name: WORKFLOW }, body: { environment: 'test' } }),
    );
    expect(hook.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(hook.hook.path).toBe(`/hooks/${hook.hook.hookId}`);
  });
});

describe('govern', () => {
  it('listPolicies, listPolicyVariants, getVariantReport, selectPolicyVariant', async () => {
    const policies = allRoutes.listPolicies.response.parse(await call('dev', 'listPolicies'));
    expect(policies.policies.length).toBeGreaterThan(0);
    expect(
      policies.policies.every(
        (policy) => policy.assurance !== 'proven_per_call' || policy.language === 'cedar',
      ),
    ).toBe(true);
    const variants = allRoutes.listPolicyVariants.response.parse(await call('dev', 'listPolicyVariants'));
    const variant = variants.variants.find(
      (candidate) => !variants.selections.some((selected) => selected.variantId === candidate.variantId),
    );
    expect(variant).toBeDefined();
    state.variantId = variant?.variantId ?? '';
    state.variantTool = variant?.tool ?? '';
    // No verification report exists yet (Greenlight has not run): the replay report is what the person saw.
    const shown = variant?.replayReportRef ?? '';
    const report = allRoutes.getVariantReport.response.parse(
      await call('sam', 'getVariantReport', { params: { variantId: state.variantId } }),
    );
    expect(report.replay.synthetic).toBe(true);
    await call('sam', 'selectPolicyVariant', {
      body: {
        tool: state.variantTool,
        variantId: state.variantId,
        reportShownRef: shown,
      },
    });
    expect(h.ports.policyAdmin.names('hanse', 'test')).toContain(state.variantId);
  }, 60_000);

  it('getEnforcementMode, setEnforcementMode', async () => {
    const before = allRoutes.getEnforcementMode.response.parse(await call('dev', 'getEnforcementMode'));
    expect(before.environments.map((environment) => environment.mode)).toEqual(['ENFORCE', 'ENFORCE']);
    await call('sam', 'setEnforcementMode', { body: { environment: 'test', mode: 'LOG_ONLY' } });
    expect(h.ports.policyAdmin.modes.get('hanse/test')).toBe('LOG_ONLY');
    await call('sam', 'setEnforcementMode', { body: { environment: 'test', mode: 'ENFORCE' } });
  });

  it('draftCustomPolicy, getCustomPolicy, confirmCustomPolicy, setPolicyActivation', async () => {
    const dir = join(assets.root, 'policies', 'custom-examples');
    h.ports.model
      .script('draft-custom-policy', {
        ruleClass: 'per_call',
        text: readFileSync(join(dir, 'lower-weight-needs-approval.cedar'), 'utf8'),
        reading:
          'A weight correction that lowers the declared weight is refused unless a person approved it.',
      })
      .script('draft-custom-property', {
        text: readFileSync(join(dir, 'lower-weight-needs-approval.property.cedar'), 'utf8'),
        reading: 'No correction below the declared weight is ever allowed outside the approved lane.',
      });
    const drafted = allRoutes.draftCustomPolicy.response.parse(
      await call('sam', 'draftCustomPolicy', {
        body: {
          sentence: 'A weight correction that lowers the declared weight needs approval.',
          tools: ['tms___correctWeight'],
        },
      }),
    );
    expect(drafted.pipeline.state).toBe('awaiting_confirmation');
    expect(drafted.modelId).toBe('test-model');
    expect(drafted.pipeline.boundedCheck?.proven).toBe(false);
    state.pipelineId = drafted.pipeline.pipelineId;
    await call('dev', 'getCustomPolicy', { params: { pipelineId: state.pipelineId } });
    const confirmed = allRoutes.confirmCustomPolicy.response.parse(
      await call('sam', 'confirmCustomPolicy', {
        params: { pipelineId: state.pipelineId },
        body: { policyReadingConfirmed: true, propertyReadingConfirmed: true },
      }),
    );
    state.policyId = confirmed.pipeline.policyId ?? '';
    expect(state.policyId).toMatch(/^pol_/);
    const activated = allRoutes.setPolicyActivation.response.parse(
      await call('sam', 'setPolicyActivation', {
        params: { policyId: state.policyId },
        body: { environment: 'test', mode: 'ENFORCE' },
      }),
    );
    expect(activated.policy.assurance).toBe('analysed');
  }, 120_000);
});

describe('run', () => {
  it('startRun, listRuns, getRun', async () => {
    const started = allRoutes.startRun.response.parse(
      await call('dev', 'startRun', {
        body: { environment: 'test', workflow: WORKFLOW, input: state.sample },
      }),
    );
    state.runId = started.run.runId;
    expect(h.ports.executions.started.at(-1)?.runId).toBe(state.runId);
    const runs = allRoutes.listRuns.response.parse(
      await call('dev', 'listRuns', { query: { environment: 'test' } }),
    );
    expect(runs.runs.map((run) => run.runId)).toContain(state.runId);
    await call('dev', 'getRun', { params: { runId: state.runId } });
  });

  it('listOperatorRequests, getOperatorRequest, decideOperatorRequest', async () => {
    const taken = await h.services.operators.intake(
      queueMessage({
        kind: 'operator',
        tenantId: 'hanse',
        environment: 'test',
        runId: state.runId,
        stepId: 'post-fees',
        reason: 'outcome_unknown',
        tool: 'tms___postCharge',
        ledgerState: 'RESERVED',
        requestedAt: h.clock.now().toISOString(),
        taskToken: 'operator-task-token',
      }),
    );
    expect(taken).toBe(true);
    const listed = allRoutes.listOperatorRequests.response.parse(
      await call('carla', 'listOperatorRequests', { query: { state: 'open', runId: state.runId } }),
    );
    const requestId = listed.requests[0]?.requestId ?? '';
    expect(listed.requests.map((parked) => parked.runId)).toEqual([state.runId]);
    const detail = allRoutes.getOperatorRequest.response.parse(
      await call('carla', 'getOperatorRequest', { params: { requestId } }),
    );
    expect(detail.canDecide).toBe(true);
    const decided = allRoutes.decideOperatorRequest.response.parse(
      await call('carla', 'decideOperatorRequest', {
        params: { requestId },
        body: { decision: 'retry', reason: 'The TMS has no such charge; post it again.' },
      }),
    );
    expect(decided.request.state).toBe('decided');
    expect(h.ports.executions.taskResults.at(-1)).toMatchObject({
      taskToken: 'operator-task-token',
      result: { success: { decision: 'retry' } },
    });
  });

  it('projects run events: listRunEvents, getRunTrace, getRunCost, verifyRunAudit, listDecisions', async () => {
    const runId = RunIdSchema.parse(state.runId);
    const auditHash = writeAuditChain(h.ports.objects, 'hanse', 'test', runId, 3);
    const bundle = allRoutes.getBundle.response.parse(
      await call('dev', 'getBundle', { params: { name: WORKFLOW, version: 1 } }),
    );
    const machine = `arn:aws:states:eu-central-1:222222222222:stateMachine:${stateMachineName('dev', hanse, 'test', WorkflowNameSchema.parse(WORKFLOW))}`;
    const events = new RunScript('hanse', 'test', runId).happyPath(
      `${WORKFLOW}@1`,
      bundle.bundle.bundleHash,
      auditHash,
    );
    for (const event of events) {
      expect(await h.services.projector.handle(queueMessage(envelope(event, { resources: [machine] })))).toBe(
        true,
      );
    }
    const page = allRoutes.listRunEvents.response.parse(
      await call('dev', 'listRunEvents', { params: { runId }, query: { after: 2 } }),
    );
    expect(page.events.map((event) => event.seq)).toEqual([3, 4, 5, 6, 7, 8]);
    expect(page.complete).toBe(true);
    const trace = allRoutes.getRunTrace.response.parse(
      await call('dev', 'getRunTrace', { params: { runId } }),
    );
    expect(trace.steps.length).toBe(2);
    const cost = allRoutes.getRunCost.response.parse(await call('dev', 'getRunCost', { params: { runId } }));
    expect(cost.totalMicroUsd).toBe(4200);
    const audit = allRoutes.verifyRunAudit.response.parse(
      await call('sam', 'verifyRunAudit', { params: { runId } }),
    );
    expect(audit.verified).toBe(true);
    const decisions = allRoutes.listDecisions.response.parse(
      await call('sam', 'listDecisions', { query: { environment: 'test', runId } }),
    );
    expect(decisions.decisions.map((decision) => decision.effect).sort()).toEqual(['allow', 'deny']);
  });

  it('cancelRun', async () => {
    const started = allRoutes.startRun.response.parse(
      await call('dev', 'startRun', {
        body: { environment: 'test', workflow: WORKFLOW, input: state.sample },
      }),
    );
    state.secondRunId = started.run.runId;
    const cancelled = allRoutes.cancelRun.response.parse(
      await call('dev', 'cancelRun', {
        params: { runId: state.secondRunId },
        body: { reason: 'Wrong manifest attached.' },
      }),
    );
    expect(cancelled.run.status).toBe('cancelled');
    expect(h.ports.executions.stopped).toContain(state.secondRunId);
  });

  it('listApprovals, getApproval, getApprovalEvidence, decideApproval', async () => {
    const approvalId = newId('apr', h.clock.now());
    state.approvalId = approvalId;
    h.ports.objects.put(
      `hanse/test/payloads/${state.secondRunId}/evidence.json`,
      '{"weighbridgeKg": 23700}',
      'application/json',
    );
    const intake = await h.services.approvals.intake(
      queueMessage(
        approvalMessage({
          tenantId: 'hanse',
          environment: 'test',
          runId: state.secondRunId,
          approvalId,
          authoredBy: SUBJECTS.ben ?? '',
          requestedBy: SUBJECTS.dev ?? '',
          amountMinor: 45_000,
          expiresAt: new Date(h.clock.now().getTime() + 3_600_000).toISOString(),
        }),
      ),
    );
    expect(intake).toBe(true);
    const inbox = allRoutes.listApprovals.response.parse(
      await call('carla', 'listApprovals', { query: { state: 'pending' } }),
    );
    expect(inbox.approvals.map((approval) => approval.approvalId)).toEqual([approvalId]);
    const detail = allRoutes.getApproval.response.parse(
      await call('carla', 'getApproval', { params: { approvalId } }),
    );
    expect(detail.canDecide).toBe(true);
    const evidence = allRoutes.getApprovalEvidence.response.parse(
      await call('carla', 'getApprovalEvidence', { params: { approvalId } }),
    );
    // The reference into another tenant's prefix is not read.
    expect(evidence.evidence.map((item) => item.ref)).toEqual([
      `hanse/test/payloads/${state.secondRunId}/evidence.json`,
    ]);
    const decided = allRoutes.decideApproval.response.parse(
      await call('carla', 'decideApproval', { params: { approvalId }, body: { verdict: 'approve' } }),
    );
    expect(decided.decision.tokenNonce).toBeDefined();
    expect(h.ports.executions.taskResults.at(-1)?.taskToken).toBe('task-token-secret');
  });
});

describe('learn', () => {
  it('proposeImprovements, listImprovements, decideImprovement', async () => {
    h.ports.model.script('propose-improvements', {
      proposals: [
        {
          kind: 'instruction',
          title: 'Quote the weighbridge ticket number in the customer message',
          summary: 'The coordinator asked for the ticket number in run 1; the SOP does not require it.',
        },
      ],
    });
    const proposed = allRoutes.proposeImprovements.response.parse(
      await call('carla', 'proposeImprovements', { params: { runId: state.runId } }),
    );
    expect(proposed.proposals).toHaveLength(1);
    expect(proposed.modelId).toBe('test-model');
    // The model saw the trace without payloads.
    expect(h.ports.model.calls.at(-1)?.prompt).not.toContain('HF-SEA-10023');
    state.proposalId = proposed.proposals[0]?.proposalId ?? '';
    const listed = allRoutes.listImprovements.response.parse(await call('dev', 'listImprovements'));
    expect(listed.proposals).toHaveLength(1);
    const decided = allRoutes.decideImprovement.response.parse(
      await call('sam', 'decideImprovement', {
        params: { proposalId: state.proposalId },
        body: { verdict: 'accept' },
      }),
    );
    expect(decided.proposal.status).toBe('accepted');
  });
});

describe('promotion to prod and rollback', () => {
  it('rollbackWorkflow', async () => {
    // Prod needs someone other than the author.
    const refused = await request(h, 'ben', 'promoteWorkflowVersion', {
      params: { name: WORKFLOW, version: 1 },
      body: { to: 'prod' },
    });
    expect(refused.statusCode).toBe(403);
    await call('anna', 'promoteWorkflowVersion', {
      params: { name: WORKFLOW, version: 1 },
      body: { to: 'prod' },
    });
    const draft = manifestWorkflowDraft('hf-ontology@12');
    const saved = allRoutes.createWorkflow.response.parse(
      await call('ben', 'createWorkflow', { body: draft }),
    );
    const version = saved.version.version;
    await call('ben', 'compileWorkflowVersion', { params: { name: WORKFLOW, version } });
    await call('ben', 'startEvaluation', { params: { name: WORKFLOW, version } });
    await call('ben', 'promoteWorkflowVersion', {
      params: { name: WORKFLOW, version },
      body: { to: 'test' },
    });
    await call('anna', 'promoteWorkflowVersion', {
      params: { name: WORKFLOW, version },
      body: { to: 'prod' },
    });
    const rolled = allRoutes.rollbackWorkflow.response.parse(
      await call('anna', 'rollbackWorkflow', { params: { name: WORKFLOW }, body: { environment: 'prod' } }),
    );
    expect(rolled.workflow.live.prod).toBe(1);
  });
});

describe('invalid requests', () => {
  const runId = 'run_01J0000000000000000000000Z';
  const cases: [AnyRouteName, CallInput][] = [
    ['resolveUsers', { query: {} }],
    ['listConnections', { query: { environment: 'staging' } }],
    ['createConnection', { body: { environment: 'test', connector: '', displayName: 'x' } }],
    ['testConnection', { params: { connectionId: 'nope' }, body: { tool: 'x', input: {} } }],
    ['listTools', { query: {} }],
    ['listOntologyElements', { query: { layer: 'top' } }],
    ['reviewOntologyElement', { body: { iri: 'hf:X', verdict: 'maybe' } }],
    ['publishOntologyVersion', { body: [] }],
    ['promoteOntologyVersion', { params: { version: 'zero' } }],
    ['draftOntologyIncrement', { body: { environment: 'test' } }],
    ['queryContext', { body: { environment: 'test', question: '' } }],
    ['draftWorkflow', { body: { description: '' } }],
    ['createWorkflow', { body: { spec: { kind: 'Workflow' }, sops: {} } }],
    ['getWorkflow', { params: { name: 'Not A Name' } }],
    ['getWorkflowVersion', { params: { name: WORKFLOW, version: 0 } }],
    ['updateWorkflowVersion', { params: { name: WORKFLOW, version: 1 }, body: { sops: {} } }],
    ['getWorkflowVersionIssues', { params: { name: WORKFLOW, version: -1 } }],
    ['compileWorkflowVersion', { params: { name: 'Bad Name', version: 1 } }],
    ['promoteWorkflowVersion', { params: { name: WORKFLOW, version: 1 }, body: { to: 'draft' } }],
    ['getBundle', { params: { name: WORKFLOW, version: 'x' } }],
    ['listEvaluations', { params: { name: '-x', version: 1 } }],
    ['startEvaluation', { params: { name: WORKFLOW, version: 0 } }],
    ['getWorkflowTrigger', { params: { name: WORKFLOW }, query: { environment: 'dev' } }],
    ['createWorkflowHook', { params: { name: WORKFLOW }, body: {} }],
    ['rollbackWorkflow', { params: { name: WORKFLOW }, body: { environment: 'local' } }],
    ['listPolicies', { query: { kind: 'other' } }],
    ['getVariantReport', { params: { variantId: 'v'.repeat(81) } }],
    ['selectPolicyVariant', { body: { tool: 'tms___postCharge' } }],
    ['setEnforcementMode', { body: { environment: 'test', mode: 'OFF' } }],
    ['draftCustomPolicy', { body: { sentence: 'x', tools: [] } }],
    ['confirmCustomPolicy', { params: { pipelineId: 'cpp' }, body: { policyReadingConfirmed: 'yes' } }],
    ['setPolicyActivation', { params: { policyId: 'nope' }, body: { environment: 'test', mode: 'ENFORCE' } }],
    ['listDecisions', { query: {} }],
    ['startRun', { body: { environment: 'test', workflow: WORKFLOW } }],
    ['listRuns', { query: { status: 'sleeping' } }],
    ['getRun', { params: { runId: 'run_1' } }],
    ['listRunEvents', { params: { runId }, query: { after: 'x' } }],
    ['cancelRun', { params: { runId }, body: { reason: '' } }],
    ['getRunTrace', { params: { runId: 'nope' } }],
    ['getRunCost', { params: { runId: 'nope' } }],
    ['verifyRunAudit', { params: { runId: 'nope' } }],
    ['proposeImprovements', { params: { runId: 'nope' } }],
    ['listApprovals', { query: { state: 'stuck' } }],
    ['getApproval', { params: { approvalId: 'apr_1' } }],
    ['getApprovalEvidence', { params: { approvalId: 'apr_1' } }],
    ['decideApproval', { params: { approvalId: newId('apr', new Date()) }, body: { verdict: 'reject' } }],
    ['decideImprovement', { params: { proposalId: 'imp' }, body: { verdict: 'perhaps' } }],
    ['listOperatorRequests', { query: { state: 'waiting' } }],
    ['listOperatorRequests', { query: { runId: 'not-a-run' } }],
    ['getOperatorRequest', { params: { requestId: 'opr_1' } }],
    [
      'decideOperatorRequest',
      { params: { requestId: newId('opr', new Date()) }, body: { decision: 'retry', reason: '  ' } },
    ],
  ];

  it.each(cases)('%s answers 400 with the error body', async (name, input) => {
    const response = await request(h, 'anna', name, input);
    expect(response.statusCode, response.body).toBe(400);
    expect(errorCode(response)).toBe('validation');
    invalid.add(name);
  });
});

/** Routes whose inputs cannot be malformed: no params, query or body, or only a free-form id in the path. */
const NO_INVALID_INPUT: Readonly<Partial<Record<AnyRouteName, string>>> = {
  me: 'no input',
  listConnectors: 'no input',
  listOntologyVersions: 'no input',
  listPersonas: 'no input',
  listWorkflows: 'no input',
  listPolicyVariants: 'no input',
  getEnforcementMode: 'no input',
  listImprovements: 'no input',
  getCustomPolicy: 'the pipeline id is any non-empty string; an unknown one is a 404',
};

describe('coverage of the route table', () => {
  it('every route has a handler, a valid-request test and an invalid-request test', () => {
    const names = Object.keys(allRoutes).sort();
    expect([...h.router.registered].sort()).toEqual(names);
    expect([...valid].sort()).toEqual(names);
    expect([...invalid, ...Object.keys(NO_INVALID_INPUT)].sort()).toEqual(names);
  });
});
