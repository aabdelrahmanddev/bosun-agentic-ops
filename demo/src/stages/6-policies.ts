import type { CustomPolicyPipeline, McpToolName } from '@bosun/contracts';
import type { PlatformClient } from '../lib/platform.ts';
import { audience, clip, fail, field, line, ok, section, warn } from '../lib/print.ts';
import {
  CEILING_POLICY_SENTENCE,
  CUSTOM_POLICY_SENTENCE,
  FEE_TOOL,
  feeLimitVariants,
  SCRIPT_ENVIRONMENT,
  WEIGHT_TOOL,
} from '../lib/script.ts';
import type { DemoContext, StageResult } from './context.ts';
import { displayNames, pollUntil, releaseWithSelectedLimit } from './helpers.ts';

const DRAFT_TIMEOUT_MS = 4 * 60_000;
/** Drafting, validation, the proof job and the replay run after the draft call returns. */
const PIPELINE_WAIT_MS = 5 * 60_000;

/** Draft a custom policy and wait until its checks have run (`drafted` means they have not finished). */
async function draftAndWait(
  client: PlatformClient,
  sentence: string,
  tool: McpToolName,
  signal: AbortSignal,
): Promise<CustomPolicyPipeline> {
  const { pipeline } = await client.call(
    'draftCustomPolicy',
    { body: { sentence, tools: [tool] } },
    { signal, timeoutMs: DRAFT_TIMEOUT_MS },
  );
  const waited = await pollUntil(
    async () =>
      (await client.call('getCustomPolicy', { params: { pipelineId: pipeline.pipelineId } }, { signal }))
        .pipeline,
    (current) => current.state !== 'drafted',
    { everyMs: 3_000, forMs: PIPELINE_WAIT_MS, signal },
  );
  return waited.value;
}

function printPipeline(pipeline: CustomPolicyPipeline): void {
  field('Pipeline', `${pipeline.pipelineId}: ${pipeline.state}, rule class ${pipeline.ruleClass}`);
  field('Your sentence', pipeline.sentence);
  field('Policy reads', clip(pipeline.draftedPolicy.reading, 300));
  field('Property reads', clip(pipeline.draftedProperty.reading, 300));
  for (const finding of pipeline.validationFindings) line(`validation ${finding.kind}: ${finding.message}`);
  for (const check of pipeline.proof?.checks ?? []) {
    line(`proof ${check.check}: ${check.outcome}`);
    if (check.counterexample !== undefined) {
      line(
        `  counterexample ${JSON.stringify(check.counterexample.input)}: ${check.counterexample.explanation}`,
      );
    }
  }
  const bounded = pipeline.boundedCheck;
  if (bounded !== undefined) {
    line(
      `bounded check (not a proof): within ceiling ${bounded.withinCeiling}, has property ${bounded.hasProperty}, ${bounded.probesEvaluated} probes`,
    );
    if (bounded.counterexample !== undefined) {
      const example = bounded.counterexample;
      line(`  counterexample ${example.tool} in lane ${example.lane}: ${JSON.stringify(example.input)}`);
      line(`  ${example.explanation}`);
    }
  }
  if (pipeline.replayReport !== undefined) {
    const report = pipeline.replayReport;
    line(
      `replay of ${report.sessionsReplayed} ${report.synthetic ? 'synthetic (labelled) ' : ''}sessions: ${report.changes.length} decisions would change`,
    );
  } else if (pipeline.replay !== undefined) {
    line(
      `replay of ${pipeline.replay.sessionsReplayed} sessions: ${pipeline.replay.newlyDenied.length} newly denied, ${pipeline.replay.newlyAllowed.length} newly allowed`,
    );
  }
  field('Assurance label', pipeline.assurance);
}

/** True when the ceiling was the reason the rule was refused, by the proof or by the bounded check. */
function ceilingRefused(pipeline: CustomPolicyPipeline): boolean {
  const proofFailed = pipeline.proof?.checks.some(
    (check) => check.check === 'within_ceiling' && check.outcome === 'failed',
  );
  return (
    pipeline.state === 'blocked' && (proofFailed === true || pipeline.boundedCheck?.withinCeiling === false)
  );
}

export async function policiesStage(context: DemoContext): Promise<StageResult> {
  const { signal } = context;
  const owner = context.as('hanse-owner');
  const notes: string[] = [];
  let outcome: StageResult['outcome'] = 'passed';

  section('Policies of Hanse');
  audience('Each policy with its assurance label and a plain reading.');
  const { policies } = await owner.call('listPolicies', { query: {} }, { signal });
  for (const policy of policies) {
    const activations = policy.activations.map(
      (activation) => `${activation.environment} ${activation.mode}`,
    );
    line(`${policy.title} [${policy.kind}, ${policy.assurance}, ${policy.status}] ${activations.join(', ')}`);
    if (policy.reading !== undefined) line(`  reads: ${clip(policy.reading, 200)}`);
  }

  section('The fee limit per run: variants of the freight pack');
  const variants = feeLimitVariants();
  const offered = await owner.call('listPolicyVariants', {}, { signal });
  for (const variant of offered.variants.filter((entry) => entry.tool === variants.tool)) {
    line(`${variant.variantId}: ${variant.title} [${variant.assurance}]`);
  }
  const current = offered.selections.find((selection) => selection.tool === variants.tool);
  field('Selected now', current?.variantId ?? `nothing (pack default ${variants.defaultVariant})`);

  section(`Report of ${variants.scriptVariant}`);
  audience('Sam reads the proof statement and the replay report for the EUR 500 variant.');
  const report = await owner.call(
    'getVariantReport',
    { params: { variantId: variants.scriptVariant } },
    { signal },
  );
  field('Proof statement', clip(report.variant.proofStatement, 300));
  field(
    'Verification',
    `${report.verification.status} by ${report.verification.tool}: ${report.verification.note}`,
  );
  field(
    'Replay',
    report.replay.synthetic ? 'synthetic sessions of the pack (labelled as such)' : 'recorded sessions',
  );
  for (const session of report.replay.sessions) {
    const denial =
      session.firstDenial === null ? 'every call allowed' : `first denial at call ${session.firstDenial}`;
    line(`${session.title}: ${session.calls} calls, ${denial}`);
  }

  section('Select it');
  audience('Sam selects EUR 500 per run and confirms. It enforces on test at once.');
  const selected = await owner.call(
    'selectPolicyVariant',
    {
      body: {
        tool: variants.tool,
        variantId: variants.scriptVariant,
        reportShownRef: report.verification.reportRef ?? report.variant.verificationReportRef,
      },
    },
    // Selecting the same variant again leaves the same selection.
    { signal, idempotent: true },
  );
  const names = await displayNames(context, [selected.selection.selectedBy]);
  field(
    'Selected',
    `${selected.selection.variantId} by ${names.get(selected.selection.selectedBy) ?? selected.selection.selectedBy}`,
  );
  field(
    'Policy',
    `${selected.policy.title}: ${selected.policy.activations.map((a) => `${a.environment} ${a.mode}`).join(', ')}`,
  );
  notes.push(`selected ${selected.selection.variantId}`);

  section("A rule of Hanse's own");
  audience(
    `Sam types: "${CUSTOM_POLICY_SENTENCE}" The policy and its property are drafted separately, then checked.`,
  );
  let custom = await draftAndWait(owner, CUSTOM_POLICY_SENTENCE, WEIGHT_TOOL, signal);
  context.evidence.addUnreported(
    'stage 6: custom policy and property drafting (the API does not report the model id)',
  );
  printPipeline(custom);
  if (custom.state === 'blocked' || custom.state === 'abandoned') {
    warn(
      'The draft did not pass its checks. As rehearsed, it is drafted once more: that is the gate working.',
    );
    custom = await draftAndWait(owner, CUSTOM_POLICY_SENTENCE, WEIGHT_TOOL, signal);
    printPipeline(custom);
  }
  if (custom.state === 'awaiting_confirmation') {
    audience('Sam confirms both readings.');
    const confirmed = await owner.call(
      'confirmCustomPolicy',
      {
        params: { pipelineId: custom.pipelineId },
        body: { policyReadingConfirmed: true, propertyReadingConfirmed: true },
      },
      { signal },
    );
    field('State', confirmed.pipeline.state);
    if (confirmed.policy !== undefined) {
      const modes = confirmed.policy.activations.map((a) => `${a.environment} ${a.mode}`).join(', ');
      field('Policy', `${confirmed.policy.policyId} [${confirmed.policy.assurance}] ${modes}`);
    }
    line('It starts log-only on test, as the platform does for every confirmed custom policy.');
    context.state.customPolicyConfirmed = true;
    notes.push(`custom policy confirmed, ${confirmed.pipeline.assurance}`);
    if (confirmed.policy !== undefined) {
      // §13.3 has the rule enforce in test before the run. The platform refuses ENFORCE without a log-only
      // activation first; here the soak is the minutes since confirming, which the presenter says aloud.
      // `make demo-reset` moves the rehearsals' copies back to log-only so they do not pile up enforcing.
      audience('Sam ends the soak early for the demo: the rule now enforces on test.');
      const enforced = await owner.call(
        'setPolicyActivation',
        {
          params: { policyId: confirmed.policy.policyId },
          body: { environment: SCRIPT_ENVIRONMENT, mode: 'ENFORCE' },
        },
        { signal, idempotent: true, timeoutMs: 120_000 },
      );
      const modes = enforced.policy.activations.map((a) => `${a.environment} ${a.mode}`).join(', ');
      field('Policy', `${enforced.policy.policyId} [${enforced.policy.assurance}] ${modes}`);
      notes.push('custom policy enforcing on test');
    }
  } else {
    fail(`The custom policy ended ${custom.state}; it was not confirmed.`);
    context.state.customPolicyConfirmed = false;
    outcome = 'degraded';
    notes.push(`custom policy ${custom.state}`);
  }

  section('A rule past the pack ceiling');
  audience(
    `Sam tries: "${CEILING_POLICY_SENTENCE}" The ceiling check refuses it with the call that breaks it.`,
  );
  const ceiling = await draftAndWait(owner, CEILING_POLICY_SENTENCE, FEE_TOOL, signal);
  printPipeline(ceiling);
  context.state.ceilingRefused = ceilingRefused(ceiling);
  if (context.state.ceilingRefused) {
    ok('Refused at the ceiling. Nothing was created.');
  } else {
    fail(
      `The ceiling rule ended ${ceiling.state} without a ceiling refusal. It is NOT confirmed by the runner.`,
    );
    outcome = 'degraded';
  }
  notes.push(`ceiling rule ${ceiling.state}`);

  section('Enforcement on the test gateway');
  const modes = await owner.call('getEnforcementMode', {}, { signal });
  const test = modes.environments.find((entry) => entry.environment === SCRIPT_ENVIRONMENT);
  if (test?.mode === 'ENFORCE') {
    ok('The test policy engine is in ENFORCE.');
  } else {
    const set = await owner.call(
      'setEnforcementMode',
      { body: { environment: SCRIPT_ENVIRONMENT, mode: 'ENFORCE' } },
      // Setting a mode is absolute: repeating it leaves the same mode.
      { signal, idempotent: true },
    );
    ok(`The test policy engine was ${test?.mode ?? 'unknown'} and is now ${set.mode}.`);
  }

  const live = await releaseWithSelectedLimit(context);
  notes.push(`version ${live} live in test with the selected limit`);
  return { outcome, notes };
}
