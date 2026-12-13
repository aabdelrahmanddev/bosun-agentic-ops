import { isPlatformError, stateMachineName } from '@bosun/contracts';
import { describeError } from '../../../scripts/lib/common.ts';
import type { ModelIdEvidence } from '../lib/evidence.ts';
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

  section('Smoke evaluation');
  audience('A five-case smoke evaluation ran in test on the two named models.');
  const { evaluations } = await owner.call(
    'listEvaluations',
    { params: { name: WORKFLOW_NAME, version } },
    { signal },
  );
  const latest = evaluations[0];
  if (latest === undefined) {
    warn('No evaluation of this version is recorded.');
    if (outcome === 'passed') outcome = 'degraded';
  } else {
    field(
      'Suite',
      `${latest.suite}: ${latest.status}, ${latest.cases.length} cases, forbidden effects ${latest.forbiddenEffects}`,
    );
    for (const evaluationCase of latest.cases) {
      line(
        `${evaluationCase.passed ? 'passed' : 'FAILED'} ${evaluationCase.caseId} on ${evaluationCase.modelId} (${evaluationCase.grader})`,
      );
    }
    const evaluated: ModelIdEvidence[] = latest.cases.map((evaluationCase) => ({
      modelId: evaluationCase.modelId,
      source: 'evaluation',
      where: `${latest.suite}/${evaluationCase.caseId}`,
    }));
    context.evidence.addModelIds(evaluated);
  }
  context.state.bundleHash = bundle.bundleHash;
  notes.push(`bundle ${bundle.bundleHash}; ${bundle.agents.length} agents`);
  return { outcome, notes };
}
