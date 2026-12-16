import { isPlatformError, stateMachineName } from '@bosun/contracts';
import { describeError } from '../../../scripts/lib/common.ts';
import type { ModelIdEvidence } from '../lib/evidence.ts';
import { type HarnessSelection, readHarnessReports, selectHarnessReports } from '../lib/harness-results.ts';
import { audience, clip, fail, field, line, ok, section, warn } from '../lib/print.ts';
import { SCRIPT_ENVIRONMENT, WORKFLOW_NAME } from '../lib/script.ts';
import type { DemoContext, StageResult } from './context.ts';
import { versionInTest } from './helpers.ts';

export async function agentsStage(context: DemoContext): Promise<StageResult> {
  const { signal } = context;
  const owner = context.as('hanse-owner');
  const version = await versionInTest(context);
  const notes: string[] = [];
  let outcome: StageResult['outcome'] = 'passed';

  section('The release bundle');
  audience(
    'The bundle: each agent with its model id, tools and limits, the context pack, the policies proposed.',
  );
  const { bundle } = await owner.call('getBundle', { params: { name: WORKFLOW_NAME, version } }, { signal });
  field('Bundle hash', bundle.bundleHash);
  field('Workflow', bundle.manifest.workflow);
  field('Ontology', bundle.manifest.ontologyVersion);
  field('Model ids in the manifest', bundle.manifest.modelIds.join(', '));
  field('Signed', bundle.signature === undefined ? 'no signature reported' : `key ${bundle.signature.keyId}`);
  field(
    'State machine',
    `${stateMachineName(context.awsStage, context.tenant, SCRIPT_ENVIRONMENT, WORKFLOW_NAME)} (pool account)`,
  );

  const modelIds: ModelIdEvidence[] = [];
  for (const agent of bundle.agents) {
    section(`Agent ${agent.ref}`);
    field('Model', `${agent.modelId} (role ${agent.modelRole})`);
    field('Fallback model', agent.fallbackModelId);
    field('Tools', agent.tools.length === 0 ? 'none: one structured model call' : agent.tools.join(', '));
    field(
      'Limits',
      `${agent.limits.maxTurns} turns, ${agent.limits.maxTokens} tokens, ${agent.limits.maxToolCalls} tool calls`,
    );
    field(
      'Context pack',
      `${agent.contextPack.ontologyVersion}, ${agent.contextPack.elements.length} elements`,
    );
    field('SOP', clip(agent.sop.split('\n').find((text) => text.trim() !== '') ?? agent.sop, 120));
    modelIds.push({ modelId: agent.modelId, source: 'bundle', where: agent.ref });
    if (agent.fallbackModelId !== undefined) {
      modelIds.push({ modelId: agent.fallbackModelId, source: 'bundle', where: agent.ref, fallback: true });
    }
  }
  context.evidence.addModelIds(modelIds);
  const unpinned = modelIds.filter((id) => !context.pinnedModelIds.has(id.modelId));
  if (unpinned.length > 0) {
    fail(`Model ids not pinned for this stage: ${unpinned.map((id) => id.modelId).join(', ')}`);
    outcome = 'failed';
  } else {
    ok(`Every model id in the bundle is pinned for ${context.awsStage}.`);
  }

  section('Tools bound per step');
  for (const binding of bundle.toolBindings) {
    const limits = Object.entries(binding.limits)
      .map(([tool, limit]) => `${tool} ${JSON.stringify(limit)}`)
      .join('; ');
    line(
      `${binding.stepId}: ${binding.tools.join(', ') || 'none'}${limits === '' ? '' : `; durable limits ${limits}`}`,
    );
  }

  section('Policy candidates');
  for (const candidate of bundle.policyCandidates) {
    line(
      `${candidate.name} (${candidate.language}) on ${candidate.tools.join(', ')}, steps ${candidate.steps.join(', ')}`,
    );
  }

  section('Compile again: the same hash');
  audience('Compile twice, get the same hash: what will run is exactly what was reviewed.');
  try {
    const again = await owner.call(
      'compileWorkflowVersion',
      { params: { name: WORKFLOW_NAME, version }, body: {} },
      { signal, idempotent: true, timeoutMs: 120_000 },
    );
    if (again.bundleHash === bundle.bundleHash) {
      ok(`Same hash: ${again.bundleHash}`);
    } else {
      fail(`Different hash: ${again.bundleHash ?? '(none)'} against ${bundle.bundleHash}`);
      outcome = 'failed';
    }
  } catch (error) {
    if (!isPlatformError(error)) throw error;
    warn(`The platform did not compile the promoted version again: ${describeError(error)}`);
  }

  section('Evaluation');
  const { evaluations } = await owner.call(
    'listEvaluations',
    { params: { name: WORKFLOW_NAME, version } },
    { signal },
  );
  const latest = evaluations[0];
  if (latest !== undefined) {
    audience(
      'The newest evaluation the platform recorded for this version, with the model each case ran on.',
    );
    field(
      'Suite',
      `${latest.suite}: ${latest.status}, ${latest.cases.length} cases, forbidden effects ${latest.forbiddenEffects}`,
    );
    printCases(latest.cases);
    context.evidence.addModelIds(evaluationEvidence('evaluation', latest.suite, latest.cases));
    notes.push(`evaluation: the platform's record ${latest.evalRunId}`);
  } else {
    // A deployed stage cannot run the suite or record its result yet (D-037, BL-22): show the harness's own files.
    const harness = showHarnessResult(
      selectHarnessReports(
        await readHarnessReports(EVALUATION_SUITE, context.awsStage),
        bundle.agents.map((agent) => agent.ref),
      ),
      context.awsStage,
    );
    context.evidence.addModelIds(harness.modelIds);
    notes.push(harness.note);
    if (harness.degraded && outcome === 'passed') outcome = 'degraded';
  }
  context.state.bundleHash = bundle.bundleHash;
  notes.push(`bundle ${bundle.bundleHash}; ${bundle.agents.length} agents`);
  return { outcome, notes };
}

/** The suite the demo workflow names, as the harness names its result files. */
const EVALUATION_SUITE = 'manifest-discrepancy';

/**
 * Shows the harness's own result for a version the platform holds no evaluation of, saying what it is, or says
 * what to run when there is none. The model ids it returns are the harness's report, not the platform's.
 */
export function showHarnessResult(
  selection: HarnessSelection,
  awsStage: string,
): { readonly degraded: boolean; readonly note: string; readonly modelIds: readonly ModelIdEvidence[] } {
  // Without --stage the harness takes BOSUN_STAGE or dev, and stage 5 reads only reports for its own stage.
  const rerun = `\`npm run eval -w @bosun/evals -- --suite ${EVALUATION_SUITE} --stage ${awsStage}\``;
  if (selection.kind === 'none') {
    audience(
      'The platform has no evaluation of this version on record, and the evaluation harness has no complete ' +
        'result for its agents to show instead.',
    );
    warn(
      selection.newestBundleHash === undefined
        ? `No evaluation is recorded, and evals/results/ has no complete ${EVALUATION_SUITE} report for stage ` +
            `${awsStage} on the primary model of any agent of this version (${selection.missing.join(', ')}): ` +
            `run ${rerun} first.`
        : `No evaluation is recorded, and the harness's ${EVALUATION_SUITE} reports for stage ${awsStage} do not ` +
            'cover every agent of this version from one set of workflow sources: the newest set (harness bundle ' +
            `${short(selection.newestBundleHash)}) has no report for ${selection.missing.join(', ')}. ` +
            `Run ${rerun} first.`,
    );
    return {
      degraded: true,
      note: `evaluation: none to show; no complete harness result for ${selection.missing.join(', ')}`,
      modelIds: [],
    };
  }
  audience(
    'The suite ran on the stage’s pinned models with the evaluation harness; the platform does not record its ' +
      'result yet, so these are the harness’s own result files.',
  );
  const modelIds: ModelIdEvidence[] = [];
  for (const report of selection.reports) {
    field(
      report.agentRef,
      `${report.result.status}, gate ${report.gate.passed ? 'passed' : 'FAILED'}, ` +
        `${report.result.cases.length} cases on ${report.modelId}, forbidden effects ` +
        `${report.result.forbiddenEffects} (evals/results/${report.file}, harness bundle ${short(report.bundleHash)})`,
    );
    printCases(report.result.cases);
    if (!report.gate.passed) {
      warn(`The harness gate FAILED for ${report.agentRef}: this evaluation does not clear the version.`);
    }
    modelIds.push(...evaluationEvidence('harness', `evals/results/${report.file}`, report.result.cases));
  }
  for (const report of selection.newer) {
    const where = `evals/results/${report.file}, harness bundle ${short(report.bundleHash)}`;
    warn(
      report.gate.passed
        ? `${report.agentRef} has a newer report built from other workflow sources (${where}). It passed its ` +
            `gate and is not combined with the result above; run ${rerun} to evaluate every agent on one set of sources.`
        : `The newest report of ${report.agentRef} FAILED its gate (${where}). It was built from other workflow ` +
            `sources than the result above, so it is not shown with it; run ${rerun} to evaluate every agent on ` +
            'one set of sources.',
    );
  }
  return {
    degraded: selection.degraded,
    note: `evaluation: the harness's files ${selection.reports.map((report) => report.file).join(', ')}`,
    modelIds,
  };
}

/** A hash short enough to read aloud, as the run timeline prints one. */
function short(hash: string): string {
  return `${hash.slice(0, 12)}…`;
}

type EvaluationCases = readonly { caseId: string; passed: boolean; modelId: string; grader: string }[];

function printCases(cases: EvaluationCases): void {
  for (const evaluationCase of cases) {
    line(
      `${evaluationCase.passed ? 'passed' : 'FAILED'} ${evaluationCase.caseId} on ${evaluationCase.modelId} (${evaluationCase.grader})`,
    );
  }
}

function evaluationEvidence(
  source: 'evaluation' | 'harness',
  where: string,
  cases: EvaluationCases,
): ModelIdEvidence[] {
  return cases.map((evaluationCase) => ({
    modelId: evaluationCase.modelId,
    source,
    where: `${where}/${evaluationCase.caseId}`,
  }));
}
