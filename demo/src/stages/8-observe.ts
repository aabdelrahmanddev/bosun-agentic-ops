import type { RunEvent, RunId } from '@bosun/contracts';
import { describeError } from '../../../scripts/lib/common.ts';
import type { ModelIdEvidence } from '../lib/evidence.ts';
import { audience, clip, fail, field, line, ok, section, usd, warn } from '../lib/print.ts';
import { SCRIPT_ENVIRONMENT, WORKFLOW_NAME } from '../lib/script.ts';
import { formatDuration } from '../lib/timing.ts';
import type { DemoContext, StageResult } from './context.ts';

const PROPOSE_TIMEOUT_MS = 4 * 60_000;

/** The run stage 7 started, or the newest completed run of the demo workflow. */
async function runToObserve(context: DemoContext): Promise<RunId> {
  if (context.state.runId !== undefined) return context.state.runId;
  const { runs } = await context
    .as('hanse-owner')
    .call(
      'listRuns',
      { query: { environment: SCRIPT_ENVIRONMENT, workflow: WORKFLOW_NAME, status: 'completed', limit: 1 } },
      { signal: context.signal },
    );
  const latest = runs[0];
  if (latest === undefined)
    throw new Error('No completed run of the demo workflow exists. Run stage 7 first.');
  return latest.runId;
}

function stepLatency(startedAt: string, endedAt: string | undefined): string {
  return endedAt === undefined ? 'still open' : formatDuration(Date.parse(endedAt) - Date.parse(startedAt));
}

function summariseEvents(events: readonly RunEvent[]): string[] {
  const lines: string[] = [];
  for (const event of events) {
    if (event.type === 'model.called') {
      lines.push(
        `model ${event.modelId}${event.fallback ? ' (fallback)' : ''}: ${event.inputTokens} in, ${event.outputTokens} out, ${event.latencyMs} ms, ${usd(event.costMicroUsd)}`,
      );
    } else if (event.type === 'tool.called') {
      lines.push(
        `tool ${event.tool} in lane ${event.lane}: ${event.decision}, ${event.outcome}, ${event.latencyMs} ms`,
      );
    } else if (event.type === 'context.queried') {
      lines.push(`context as ${event.ref.persona} on ${event.ref.ontologyVersion}, ${event.latencyMs} ms`);
    } else if (event.type === 'approval.decided') {
      lines.push(`approval ${event.verdict}`);
    }
  }
  return lines;
}

export async function observeStage(context: DemoContext): Promise<StageResult> {
  const { signal } = context;
  const owner = context.as('hanse-owner');
  const runId = await runToObserve(context);
  const notes: string[] = [`observed ${runId}`];
  let outcome: StageResult['outcome'] = 'passed';

  section(`Trace of ${runId}`);
  audience(
    'Every step, each model call with tokens, latency and cost, each tool call with its decision, the approval.',
  );
  const trace = await owner.call('getRunTrace', { params: { runId } }, { signal });
  field('Workflow', `${trace.run.workflow}, ${trace.run.status}`);
  const modelIds: ModelIdEvidence[] = [];
  for (const { step, events } of trace.steps) {
    const item = step.itemKey === undefined ? '' : `[${step.itemKey}]`;
    line(
      `${step.stepId}${item} ${step.kind}, attempt ${step.attempt}: ${step.status}, ${stepLatency(step.startedAt, step.endedAt)}, ${usd(step.costMicroUsd)}`,
    );
    for (const text of summariseEvents(events)) line(`    ${text}`);
    for (const event of events) {
      if (event.type === 'model.called') {
        modelIds.push({
          modelId: event.modelId,
          source: 'run-event',
          where: event.stepId,
          fallback: event.fallback,
        });
      }
    }
  }
  context.evidence.addModelIds(modelIds);
  const unpinned = modelIds.filter((id) => !context.pinnedModelIds.has(id.modelId));
  if (unpinned.length > 0) {
    fail(`Model ids not pinned for ${context.awsStage}: ${unpinned.map((id) => id.modelId).join(', ')}`);
    outcome = 'failed';
  } else if (modelIds.length > 0) {
    ok(`All ${modelIds.length} model calls ran on pinned models.`);
  }

  section('Cost');
  const cost = await owner.call('getRunCost', { params: { runId } }, { signal });
  field('Total', usd(cost.totalMicroUsd));
  for (const step of cost.steps) {
    line(
      `${step.stepId}: ${step.modelCalls} model calls (${step.inputTokens} in, ${step.outputTokens} out), ${step.toolCalls} tool calls, ${usd(step.costMicroUsd)}`,
    );
  }
  context.evidence.update({
    cost: {
      totalMicroUsd: cost.totalMicroUsd,
      steps: cost.steps.map((step) => ({ stepId: step.stepId, costMicroUsd: step.costMicroUsd })),
    },
  });

  section('Audit chain');
  audience('The audit objects in S3 under Object Lock, and the hash chain verifying.');
  const audit = await owner.call('verifyRunAudit', { params: { runId } }, { signal });
  field('Records', audit.recordCount);
  field('Chain hash', audit.chainHash);
  field('Registry hash', audit.registryHash);
  field('Retained until', audit.retainUntil);
  if (audit.verified) {
    ok('The chain verifies against the registry.');
  } else {
    fail(
      `The chain does not verify${audit.brokenAt === undefined ? '' : `; first mismatch at record ${audit.brokenAt}`}.`,
    );
    outcome = 'failed';
  }
  context.state.audit = { verified: audit.verified, recordCount: audit.recordCount };
  context.evidence.update({
    audit: {
      verified: audit.verified,
      recordCount: audit.recordCount,
      ...(audit.retainUntil === undefined ? {} : { retainUntil: audit.retainUntil }),
    },
  });

  section('Improvement proposals');
  audience('The platform proposes changes from what the run showed. A person decides; nothing is applied.');
  try {
    const { proposals } = await owner.call(
      'proposeImprovements',
      { params: { runId }, body: {} },
      { signal, timeoutMs: PROPOSE_TIMEOUT_MS },
    );
    context.evidence.addUnreported('stage 8: improvement proposals (the API does not report the model id)');
    if (proposals.length === 0) line('No proposal from this run.');
    for (const proposal of proposals) {
      line(`${proposal.kind}: ${proposal.title} [${proposal.status}]`);
      line(`  ${clip(proposal.summary, 400)}`);
      if (proposal.draft?.sentence !== undefined) line(`  would draft: "${proposal.draft.sentence}"`);
    }
    line('Left for a person to accept or reject. The runner decides nothing here.');
    notes.push(`${proposals.length} improvement proposals, left undecided`);
  } catch (error) {
    warn(`No proposal: ${describeError(error)}`);
    notes.push('improvement proposal call failed');
    if (outcome === 'passed') outcome = 'degraded';
  }
  return { outcome, notes };
}
