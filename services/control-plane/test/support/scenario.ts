import {
  allRoutes,
  type RunEvent,
  RunIdSchema,
  stateMachineName,
  TenantIdSchema,
  WorkflowNameSchema,
} from '@bosun/contracts';
import { newId } from '../../src/lib/ids.ts';
import { ok } from './api.ts';
import { approvalMessage, envelope, queueMessage, RunScript, writeAuditChain } from './events.ts';
import { type Harness, manifestWorkflowDraft, SUBJECTS } from './harness.ts';

export const WORKFLOW = 'manifest-discrepancy';

/** Connects Slack in an environment of Hanse through the API, consent included. */
export async function connectSlack(h: Harness, environment: 'test' | 'prod'): Promise<void> {
  const body = { environment, connector: 'slack', displayName: 'Slack' };
  await ok(h, 'anna', 'createConnection', { body });
  h.ports.gateway.consented.add(`hanse/${environment}/slack`);
  await ok(h, 'anna', 'createConnection', { body });
}

/** Hanse's ontology v11 in the test graph, Slack connected, and the workflow compiled, evaluated and live in test. */
export async function liveInTest(
  h: Harness,
): Promise<{ bundleHash: string; sample: Record<string, unknown> }> {
  await connectSlack(h, 'test');
  await ok(h, 'erik', 'publishOntologyVersion');
  await ok(h, 'ben', 'createWorkflow', { body: manifestWorkflowDraft('hf-ontology@11') });
  const compiled = allRoutes.compileWorkflowVersion.response.parse(
    await ok(h, 'ben', 'compileWorkflowVersion', { params: { name: WORKFLOW, version: 1 } }),
  );
  if (compiled.bundleHash === undefined)
    throw new Error(`compile failed: ${JSON.stringify(compiled.issues)}`);
  await ok(h, 'ben', 'startEvaluation', { params: { name: WORKFLOW, version: 1 } });
  await ok(h, 'ben', 'promoteWorkflowVersion', {
    params: { name: WORKFLOW, version: 1 },
    body: { to: 'test' },
  });
  const trigger = allRoutes.getWorkflowTrigger.response.parse(
    await ok(h, 'dev', 'getWorkflowTrigger', { params: { name: WORKFLOW }, query: { environment: 'test' } }),
  );
  return { bundleHash: compiled.bundleHash, sample: trigger.samplePayload ?? {} };
}

export async function startRun(h: Harness, sample: Record<string, unknown>, person = 'dev'): Promise<string> {
  const started = allRoutes.startRun.response.parse(
    await ok(h, person, 'startRun', { body: { environment: 'test', workflow: WORKFLOW, input: sample } }),
  );
  return started.run.runId;
}

export function machineArn(): string {
  const name = stateMachineName(
    'dev',
    TenantIdSchema.parse('hanse'),
    'test',
    WorkflowNameSchema.parse(WORKFLOW),
  );
  return `arn:aws:states:eu-central-1:222222222222:stateMachine:${name}`;
}

/** The events of a complete run, with a valid audit chain in the fake bucket. */
export function completedRunEvents(h: Harness, runId: string, bundleHash: string): RunEvent[] {
  const auditHash = writeAuditChain(h.ports.objects, 'hanse', 'test', RunIdSchema.parse(runId), 3);
  return new RunScript('hanse', 'test', runId).happyPath(`${WORKFLOW}@1`, bundleHash, auditHash);
}

export async function project(h: Harness, events: readonly RunEvent[]): Promise<void> {
  for (const event of events) {
    const handled = await h.services.projector.handle(
      queueMessage(envelope(event, { resources: [machineArn()] }), `m-${event.seq}`),
    );
    if (!handled) throw new Error(`event ${event.seq} was not projected`);
  }
}

/** Hands the service an approval request for a fee of `amountMinor` on a run, as the executor would. */
export async function requestApproval(
  h: Harness,
  runId: string,
  fields: { amountMinor: number; requestedBy?: string; escalateTo?: string; expiresInMs?: number },
): Promise<string> {
  const approvalId = newId('apr', h.clock.now());
  const handled = await h.services.approvals.intake(
    queueMessage(
      approvalMessage({
        tenantId: 'hanse',
        environment: 'test',
        runId,
        approvalId,
        authoredBy: SUBJECTS.ben ?? '',
        requestedBy: fields.requestedBy ?? SUBJECTS.dev ?? '',
        amountMinor: fields.amountMinor,
        expiresAt: new Date(h.clock.now().getTime() + (fields.expiresInMs ?? 3_600_000)).toISOString(),
        ...(fields.escalateTo === undefined ? {} : { escalateTo: fields.escalateTo }),
      }),
    ),
  );
  if (!handled) throw new Error('approval request was not taken in');
  return approvalId;
}
