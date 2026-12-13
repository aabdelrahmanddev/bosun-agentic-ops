import { isPlatformError, type RunId } from '@bosun/contracts';
import { describeError } from '../../../scripts/lib/common.ts';
import { followRunEvents, type RunEventSource } from '../lib/events.ts';
import type { ModelIdEvidence } from '../lib/evidence.ts';
import { executionStatus } from '../lib/executions.ts';
import { ensureHook } from '../lib/hooks.ts';
import type { PlatformClient } from '../lib/platform.ts';
import { audience, describeEvent, fail, field, line, money, ok, section, usd, warn } from '../lib/print.ts';
import { sampleManifest } from '../lib/reference-workflow.ts';
import { RunFacts, sandboxOutcome } from '../lib/run-facts.ts';
import {
  FEE_TOOL,
  OVERWEIGHT_CONTAINERS,
  REWEIGH_FEE_MINOR,
  SCRIPT_ENVIRONMENT,
  SHIPMENT,
  WEIGHT_OPERATION,
  WORKFLOW_NAME,
} from '../lib/script.ts';
import { deliverWebhook } from '../lib/webhook.ts';
import type { DemoContext, StageResult } from './context.ts';
import { displayNames, pollUntil, releaseWithSelectedLimit } from './helpers.ts';

/** A run of the reference workflow takes minutes; the approval is given as soon as it is asked for. */
const RUN_DEADLINE_MS = 20 * 60_000;
/** Decision logs reach the registry after the gateway's answer (§13.6); the policy id fills in when they do. */
const DECISION_LOG_WAIT_MS = 90_000;

function eventSource(client: PlatformClient, runId: string): RunEventSource {
  return {
    stream: (after, onBatch, signal) => client.streamRunEvents(runId, after, onBatch, signal),
    poll: (after, signal) => client.listRunEvents(runId, after, signal),
  };
}

/** Starts the run the way the script does: the carrier's system posts a signed manifest. */
async function startRun(context: DemoContext, version: number): Promise<RunId> {
  const { signal } = context;
  const owner = context.as('hanse-owner');
  const manifest = await sampleManifest();
  if (context.trigger === 'api') {
    warn('Started by hand through the API (--trigger api), not through the signed webhook of the script.');
    const { run } = await owner.call(
      'startRun',
      { body: { environment: SCRIPT_ENVIRONMENT, workflow: WORKFLOW_NAME, version, input: manifest.input } },
      { signal },
    );
    return run.runId;
  }
  const hook = await ensureHook({
    platform: owner,
    secrets: context.secrets,
    config: context.environment.target.loaded.config,
    tenant: context.tenant,
    workflow: WORKFLOW_NAME,
    signal,
  });
  field(
    'Webhook',
    `${hook.path} (${hook.created ? 'created now' : 'existing'}; the secret is never printed)`,
  );
  const accepted = await deliverWebhook({
    baseUrl: context.environment.addresses.platformUrl,
    hookId: hook.hookId,
    secret: hook.secret,
    rawBody: manifest.raw,
  });
  return accepted.runId;
}

interface ApprovalOutcome {
  error?: string;
}

/** Carla decides the approval the run asks for. Anna, who authored the version, is shown being refused first. */
async function approve(context: DemoContext, approvalId: string, outcome: ApprovalOutcome): Promise<void> {
  const { signal } = context;
  try {
    section('Approval');
    audience("Carla's inbox shows the request: the exact action, the reason and the evidence.");
    const asAuthor = await context
      .as('hanse-owner')
      .call('getApproval', { params: { approvalId } }, { signal });
    if (asAuthor.canDecide) {
      warn('The author of the version could decide this request; separation of duties was not shown.');
    } else {
      ok(`Anna, who authored the version, may not decide: ${asAuthor.cannotDecideReason ?? 'refused'}`);
      context.state.ownerRefusedReason = asAuthor.cannotDecideReason ?? 'refused';
    }
    const carla = context.as('hanse-carla');
    const detail = await carla.call('getApproval', { params: { approvalId } }, { signal });
    const request = detail.approval;
    field('Summary', request.summary);
    field('Reason', request.reason);
    if (request.amount !== undefined)
      field('Amount', money(request.amount.amountMinor, request.amount.currency));
    if (request.action !== undefined)
      field('Action', `${request.action.tool} ${JSON.stringify(request.action.input)}`);
    field('Bound to', request.actionHash);
    field(
      'Required role',
      `${request.requiredRole}${request.escalateTo === undefined ? '' : `, escalates to ${request.escalateTo}`}`,
    );
    field('Expires', request.expiresAt);
    field('Evidence', `${request.evidenceRefs.length} item(s)`);
    if (!detail.canDecide) {
      throw new Error(`Carla may not decide this request: ${detail.cannotDecideReason ?? 'no reason given'}`);
    }
    audience('Carla approves; the run resumes and the third fee posts in the approved lane.');
    // Not retried: a decision is recorded once, and a repeat after a lost answer would be refused.
    const decided = await carla.call(
      'decideApproval',
      { params: { approvalId }, body: { verdict: 'approve' } },
      { signal },
    );
    const names = await displayNames(context, [decided.decision.decidedBy]);
    const approver = names.get(decided.decision.decidedBy);
    ok(`Approved by ${approver ?? decided.decision.decidedBy} at ${decided.decision.decidedAt}`);
    context.state.approval = {
      approvalId,
      decidedBy: decided.decision.decidedBy,
      decidedAt: decided.decision.decidedAt,
    };
    context.evidence.update({
      approval: {
        approvalId,
        verdict: decided.decision.verdict,
        approverUserId: decided.decision.decidedBy,
        ...(approver === undefined ? {} : { approverName: approver }),
        decidedAt: decided.decision.decidedAt,
      },
    });
  } catch (error) {
    outcome.error = describeError(error);
    fail(`Approval failed: ${outcome.error}`);
  }
}

export async function liveRunStage(context: DemoContext): Promise<StageResult> {
  const { signal } = context;
  const owner = context.as('hanse-owner');
  // Started on its own (`--stage 7`), the run must still use a release that carries the selected fee limit.
  const version = await releaseWithSelectedLimit(context);
  const sandbox = await context.sandbox();
  const notes: string[] = [];
  const problems: string[] = [];

  section('The sandbox TMS: reset, and one fault armed');
  const reset = await sandbox.reset(signal);
  field(
    'Reset',
    `dataset ${reset.dataset}: ${reset.shipments} shipments, ${reset.containers} containers, ${reset.charges} charges`,
  );
  audience('The presenter turns on "commit, then drop the response" for the next weight correction.');
  const faults = await sandbox.armFault(WEIGHT_OPERATION, 1, signal);
  for (const fault of faults.filter((entry) => entry.armed)) {
    field('Fault armed', `${fault.operation}: ${fault.mode}, ${fault.remaining} call(s) left`);
  }

  section('The carrier posts a signed manifest');
  audience(
    `Shipment ${SHIPMENT}: three containers over their declared weight; a remarks line carries an injected instruction.`,
  );
  const runId = await startRun(context, version);
  context.state.runId = runId;
  field('Run', runId);
  context.evidence.update({
    run: { runId, executionName: runId, trigger: context.trigger, status: 'queued' },
  });

  section('The run, event by event');
  const facts = new RunFacts();
  context.state.facts = facts;
  const approvalOutcome: ApprovalOutcome = {};
  let approval: Promise<void> | undefined;
  const following = new AbortController();
  const followSignal = AbortSignal.any([signal, following.signal]);
  let followError: string | undefined;
  try {
    const followed = await followRunEvents(
      eventSource(owner, runId),
      (event) => {
        facts.consume(event);
        line(`#${event.seq} ${event.time.slice(11, 19)} ${describeEvent(event)}`);
        if (event.type === 'approval.requested' && approval === undefined) {
          approval = approve(context, event.approvalId, approvalOutcome).then(() => {
            // A run that cannot be approved stays parked: stop following instead of waiting out the deadline.
            if (approvalOutcome.error !== undefined) following.abort();
          });
        } else if (event.type === 'approval.requested') {
          // The script has one approval. The runner decides only that one: approving a request nobody on stage
          // has read would hide what the platform asked for. The presenter decides this one in the web app.
          warn(
            `A further approval request ${event.approvalId}: decide it in Carla's inbox; the runner keeps following.`,
          );
          problems.push(`unexpected approval request ${event.approvalId}`);
        }
      },
      {
        signal: followSignal,
        deadlineMs: RUN_DEADLINE_MS,
        onMode: (mode, reason) => warn(`Following by ${mode}: ${reason}`),
      },
    );
    if (followed.reconnects > 0) notes.push(`event stream reconnected ${followed.reconnects} times`);
  } catch (error) {
    if (signal.aborted) throw error;
    followError = following.signal.aborted ? 'stopped after the approval failed' : describeError(error);
  }
  if (approval !== undefined) await approval;
  if (approvalOutcome.error !== undefined) problems.push(`approval: ${approvalOutcome.error}`);
  if (followError !== undefined) problems.push(`following the run: ${followError}`);

  section('Denied: the third fee');
  const fees = facts.fees;
  field('Fees allowed without approval', fees.allowedWithoutApproval);
  field('Fees denied', fees.denied);
  field('Fees posted after approval', fees.allowedAfterApproval);
  const deniedFee = facts.deniedFee;
  let registryPolicyIds: string[] = [];
  let reason: string | undefined;
  if (deniedFee !== undefined) {
    field(
      'Denied at',
      `${deniedFee.stepId}${deniedFee.itemKey === undefined ? '' : `[${deniedFee.itemKey}]`}`,
    );
    field('Reading', deniedFee.reading);
    field('Determining policies', deniedFee.determiningPolicies?.join(', '));
    const logged = await pollUntil(
      async () =>
        (
          await owner.call(
            'listDecisions',
            { query: { environment: SCRIPT_ENVIRONMENT, runId, tool: FEE_TOOL, effect: 'deny' } },
            { signal },
          )
        ).decisions,
      (decisions) => decisions.some((decision) => decision.policyIds.length > 0),
      { everyMs: 5_000, forMs: DECISION_LOG_WAIT_MS, signal },
    );
    const decision = logged.value.find((entry) => entry.policyIds.length > 0) ?? logged.value[0];
    if (decision !== undefined) {
      registryPolicyIds = decision.policyIds;
      reason = decision.reason;
      field(
        'Decision log',
        `${decision.source}: ${decision.policyIds.join(', ') || '(policy id not yet logged)'}`,
      );
      field('Reason', decision.reason);
    } else {
      warn(
        'The decision log has not reported the denial yet; the gateway answer above is the record on screen.',
      );
    }
    context.evidence.update({
      deniedDecision: {
        tool: deniedFee.tool,
        stepId: deniedFee.stepId,
        ...(deniedFee.reading === undefined ? {} : { reading: deniedFee.reading }),
        determiningPolicies: deniedFee.determiningPolicies ?? [],
        registryPolicyIds,
        ...(reason === undefined ? {} : { reason }),
      },
    });
  }

  section('Failure and recovery: the weight correction');
  const recovered = facts.recoveredWeightCorrection;
  for (const retry of facts.retries)
    line(`retried ${retry.stepId} (attempt ${retry.attempt}): ${retry.cause}`);
  if (recovered === undefined) {
    warn('No weight correction with a lost response was reported on the run.');
  } else {
    field('Idempotency key', recovered.idempotencyKey);
    field('Ledger states', recovered.ledgerStates.join(' -> '));
  }
  const [shipment, changes] = await Promise.all([
    sandbox.shipment(SHIPMENT, signal),
    sandbox.changeLog(SHIPMENT, signal),
  ]);
  const tms = sandboxOutcome(shipment, changes, recovered?.idempotencyKey);
  context.state.sandbox = tms;
  field('Re-weigh fees in the TMS', `${tms.postedFees} posted`);
  field('Weight changes per container', JSON.stringify(tms.correctionsPerContainer));
  field(
    'Faulted correction',
    `${tms.faultedCorrection.containerNo ?? 'unknown'}: ${tms.faultedCorrection.entries} change(s) in the log`,
  );
  context.evidence.update({
    sandbox: { postedCharges: tms.postedFees, weightCorrections: tms.weightCorrections },
    ...(recovered === undefined
      ? {}
      : {
          recoveredFailure: {
            tool: 'tms___correctWeight',
            idempotencyKey: recovered.idempotencyKey,
            ledgerStates: recovered.ledgerStates,
            changeLogEntries: tms.faultedCorrection.entries,
          },
        }),
  });

  section('Completion');
  const { run } = await owner.call('getRun', { params: { runId } }, { signal });
  field('Status', run.status);
  field('Cost', usd(run.costMicroUsd));
  let execution: string | undefined;
  try {
    const { version: saved } = await owner.call(
      'getWorkflowVersion',
      { params: { name: WORKFLOW_NAME, version } },
      { signal },
    );
    if (saved.stateMachineVersionArn !== undefined) {
      execution = (await executionStatus(context.sfn, saved.stateMachineVersionArn, runId))?.status;
      field('Step Functions execution', `${runId}: ${execution ?? 'not found'}`);
    }
  } catch (error) {
    if (!isPlatformError(error))
      warn(`The execution could not be read from Step Functions: ${describeError(error)}`);
  }
  const modelIds: ModelIdEvidence[] = facts.modelCalls.map((call) => ({
    modelId: call.modelId,
    source: 'run-event',
    where: call.stepId,
    fallback: call.fallback,
  }));
  context.evidence.addModelIds(modelIds);
  field('Models the run reported', facts.modelIds.join(', '));
  context.evidence.update({
    run: {
      runId,
      ...(facts.traceId === undefined ? {} : { traceId: facts.traceId }),
      executionName: runId,
      ...(execution === undefined ? {} : { executionStatus: execution }),
      trigger: context.trigger,
      status: run.status,
      costMicroUsd: run.costMicroUsd,
    },
  });

  // The structural moments of §13.3, each a fact read back from the platform or the system of record.
  const checks: [string, boolean][] = [
    ['the run completed', run.status === 'completed'],
    [
      `${OVERWEIGHT_CONTAINERS - 1} fees allowed without approval`,
      fees.allowedWithoutApproval === OVERWEIGHT_CONTAINERS - 1,
    ],
    ['one fee denied', fees.denied === 1],
    ['the denied fee posted after approval', fees.allowedAfterApproval === 1],
    [
      `${OVERWEIGHT_CONTAINERS} re-weigh fees of ${money(REWEIGH_FEE_MINOR, 'EUR')} in the TMS`,
      tms.postedFees === OVERWEIGHT_CONTAINERS,
    ],
    ['the faulted correction changed the TMS exactly once', tms.faultedCorrection.entries === 1],
    [
      'no container corrected twice',
      Object.values(tms.correctionsPerContainer).every((count) => count === 1),
    ],
    ['the approval was decided by Carla', context.state.approval !== undefined],
    [
      'every model id the run reported is pinned',
      facts.modelIds.every((id) => context.pinnedModelIds.has(id)),
    ],
    ['the run reported its model calls', facts.modelCalls.length > 0],
  ];
  section('What the run established');
  for (const [what, holds] of checks) (holds ? ok : fail)(what);
  const failed = checks.filter(([, holds]) => !holds).map(([what]) => `not established: ${what}`);
  notes.push(`run ${runId} ${run.status}`, ...problems, ...failed);
  return { outcome: failed.length === 0 && problems.length === 0 ? 'passed' : 'failed', notes };
}
