import { describeError } from '../../scripts/lib/common.ts';
import type { DemoArguments } from './lib/args.ts';
import type { DemoEnvironment } from './lib/aws.ts';
import { EVIDENCE_DIR, type Evidence, EvidenceRecorder, type StageEvidence } from './lib/evidence.ts';
import { fail, field, heading, line, warn } from './lib/print.ts';
import {
  againstBudget,
  budgetFor,
  DEMO_STAGES,
  formatDuration,
  type StageNumber,
  stageInfo,
} from './lib/timing.ts';
import { connectStage } from './stages/1-connect.ts';
import { ontologyStage } from './stages/2-ontology.ts';
import { contextStage } from './stages/3-context.ts';
import { workflowStage } from './stages/4-workflow.ts';
import { agentsStage } from './stages/5-agents.ts';
import { policiesStage } from './stages/6-policies.ts';
import { liveRunStage } from './stages/7-live-run.ts';
import { observeStage } from './stages/8-observe.ts';
import { createDemoContext, type DemoContext, type DemoState, type StageResult } from './stages/context.ts';

/**
 * Drives the stages of the script (§13.3) in order through the platform's API, printing what the audience
 * sees, the platform's own output and the time against each stage's budget, and leaving an evidence file.
 * The CLI (`npm run demo`) and the end-to-end test call this same function.
 */

type Stage = (context: DemoContext) => Promise<StageResult>;

const STAGES: Readonly<Record<StageNumber, Stage>> = {
  1: connectStage,
  2: ontologyStage,
  3: contextStage,
  4: workflowStage,
  5: agentsStage,
  6: policiesStage,
  7: liveRunStage,
  8: observeStage,
};

/**
 * From stage 4 on, each stage builds on the one before (workflow, bundle, policy selection, run). A failure
 * there stops the demo instead of showing later stages on a broken chain. Stages 1 to 3 stand alone.
 */
const FIRST_CHAINED_STAGE = 4;

export interface RunDemoOptions {
  readonly environment: DemoEnvironment;
  readonly args: DemoArguments;
  readonly signal: AbortSignal;
  /** Where the evidence file goes: `demo/evidence/` unless given; `null` writes none. */
  readonly evidenceDirectory?: URL | null;
  /** Called before every stage but the first, for `--pause`. */
  readonly beforeStage?: (stage: StageNumber) => Promise<void>;
}

export interface DemoOutcome {
  readonly failed: boolean;
  readonly evidence: Evidence;
  readonly evidencePath: string | undefined;
  readonly state: DemoState;
}

export async function runDemo(options: RunDemoOptions): Promise<DemoOutcome> {
  const { args, environment, signal } = options;
  const startedAt = new Date();
  const evidence = new EvidenceRecorder(
    { awsStage: environment.target.stage, tenant: args.tenant, startedAt },
    options.evidenceDirectory === undefined ? EVIDENCE_DIR : options.evidenceDirectory,
  );
  const context = createDemoContext({
    environment,
    tenant: args.tenant,
    trigger: args.trigger,
    signal,
    evidence,
  });
  const total = Date.now();
  let failed = false;

  heading(
    `Bosun demo on ${environment.target.stage}, tenant ${args.tenant}: stages ${args.fromStage} to ${args.toStage}, budget ${formatDuration(budgetFor(args.fromStage, args.toStage) * 1000)}`,
  );
  field('Platform', environment.addresses.platformUrl);
  field('Pinned models', [...context.pinnedModelIds].join(', '));

  for (const { number } of DEMO_STAGES) {
    if (number < args.fromStage || number > args.toStage) continue;
    if (number > args.fromStage && options.beforeStage !== undefined) await options.beforeStage(number);
    const info = stageInfo(number);
    heading(`Stage ${number}. ${info.name} (budget ${formatDuration(info.budgetSeconds * 1000)})`);
    const started = Date.now();
    let result: StageResult;
    try {
      result = await STAGES[number](context);
    } catch (error) {
      if (signal.aborted) throw error;
      fail(`Stage ${number} stopped: ${describeError(error)}`);
      result = { outcome: 'failed', notes: [describeError(error)] };
    }
    const elapsedMs = Date.now() - started;
    const reading = againstBudget(elapsedMs, info.budgetSeconds);
    line('');
    line(`Stage ${number} ${result.outcome}: ${reading.text}`);
    const stageEvidence: StageEvidence = {
      number,
      name: info.name,
      budgetSeconds: info.budgetSeconds,
      elapsedMs,
      withinBudget: reading.within,
      outcome: result.outcome,
      notes: [...result.notes],
    };
    evidence.addStage(stageEvidence);
    if (result.outcome === 'failed') {
      failed = true;
      if (number >= FIRST_CHAINED_STAGE && number < args.toStage) {
        warn(`The stages after ${number} depend on it; the demo stops here.`);
        break;
      }
    }
  }

  const elapsed = againstBudget(Date.now() - total, budgetFor(args.fromStage, args.toStage));
  heading(`Demo ${failed ? 'ended with a failed stage' : 'complete'}: ${elapsed.text}`);
  evidence.update({ outcome: failed ? 'failed' : 'completed' });
  const unreported = evidence.current.unreportedModelCalls;
  if (unreported.length > 0) {
    line('Model calls whose model id the platform does not report (listed, not guessed):');
    for (const what of unreported) line(`  - ${what}`);
  }
  if (evidence.path !== undefined) field('Evidence', evidence.path);
  return { failed, evidence: evidence.current, evidencePath: evidence.path, state: context.state };
}
