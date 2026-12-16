import { mkdirSync, writeFileSync } from 'node:fs';
import { StageNameSchema } from '@bosun/contracts';
import { z } from 'zod';

/**
 * The evidence a demo run leaves behind: `demo/evidence/<AWS stage>-<UTC timestamp>.json`. It holds what the
 * platform reported (ids, decisions, model ids, timings, cost), never anything the runner made up, so that
 * `docs/VERIFICATION.md` can be filled from it. One thing comes from elsewhere and says so: model ids that stage
 * 5 read from the evaluation harness's result files carry the source `harness` (D-037). It is rewritten after
 * every stage, so a run that stops half-way still leaves what it established.
 */

export const EVIDENCE_DIR = new URL('../../evidence/', import.meta.url);

const StageOutcomeSchema = z.enum(['passed', 'degraded', 'failed', 'skipped']);
export type StageOutcome = z.infer<typeof StageOutcomeSchema>;

export const StageEvidenceSchema = z.strictObject({
  number: z.int().min(1).max(8),
  name: z.string().min(1),
  budgetSeconds: z.int().positive(),
  elapsedMs: z.int().nonnegative(),
  withinBudget: z.boolean(),
  outcome: StageOutcomeSchema,
  /** What the stage established or could not, in one line each. */
  notes: z.array(z.string()),
});
export type StageEvidence = z.infer<typeof StageEvidenceSchema>;

/**
 * A model id exactly as it was reported, and by what. `run-event`, `bundle` and `evaluation` are the platform's
 * own reports: a run's events, the release bundle, an evaluation the registry recorded. `harness` is a result
 * file the evaluation harness wrote in `evals/results/` on the machine running the demo. The platform never saw
 * that file, and it may come from any run for the stage, so it is kept apart from `evaluation`.
 */
export const ModelIdEvidenceSchema = z.strictObject({
  modelId: z.string().min(1),
  source: z.enum(['run-event', 'bundle', 'evaluation', 'harness']),
  /** The step, agent or evaluation case the id belongs to; for `harness`, the result file and the case. */
  where: z.string().min(1),
  fallback: z.boolean().optional(),
});
export type ModelIdEvidence = z.infer<typeof ModelIdEvidenceSchema>;

export const EvidenceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  awsStage: StageNameSchema,
  tenant: z.string().min(1),
  startedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  /** `running` until the last stage asked for has ended. */
  outcome: z.enum(['running', 'completed', 'failed']),
  stages: z.array(StageEvidenceSchema),
  modelIds: z.array(ModelIdEvidenceSchema),
  /** Model calls the platform made and its API does not report a model id for. Listed, not guessed. */
  unreportedModelCalls: z.array(z.string()),
  workflow: z
    .strictObject({
      name: z.string(),
      version: z.int().positive(),
      bundleHash: z.string().optional(),
      /** True when the live draft failed and the reference workflow was used, as the script allows. */
      referenceFallback: z.boolean(),
    })
    .optional(),
  run: z
    .strictObject({
      runId: z.string(),
      traceId: z.string().optional(),
      /** The Step Functions execution name. A run id is the execution name (contracts, `RunIdSchema`). */
      executionName: z.string(),
      executionStatus: z.string().optional(),
      trigger: z.enum(['webhook', 'api']),
      status: z.string(),
      costMicroUsd: z.int().nonnegative().optional(),
    })
    .optional(),
  deniedDecision: z
    .strictObject({
      tool: z.string(),
      stepId: z.string(),
      reading: z.string().optional(),
      determiningPolicies: z.array(z.string()),
      registryPolicyIds: z.array(z.string()),
      reason: z.string().optional(),
    })
    .optional(),
  approval: z
    .strictObject({
      approvalId: z.string(),
      verdict: z.string(),
      approverUserId: z.string(),
      approverName: z.string().optional(),
      decidedAt: z.string(),
    })
    .optional(),
  recoveredFailure: z
    .strictObject({
      tool: z.string(),
      idempotencyKey: z.string(),
      /** Ledger states reported on the run's events for this key, in order. */
      ledgerStates: z.array(z.string()),
      /** Sandbox change-log entries under this key: 1 means the change landed exactly once. */
      changeLogEntries: z.int().nonnegative(),
    })
    .optional(),
  sandbox: z
    .strictObject({
      postedCharges: z.int().nonnegative(),
      weightCorrections: z.int().nonnegative(),
    })
    .optional(),
  audit: z
    .strictObject({
      verified: z.boolean(),
      recordCount: z.int().nonnegative(),
      retainUntil: z.string().optional(),
    })
    .optional(),
  cost: z
    .strictObject({
      totalMicroUsd: z.int().nonnegative(),
      steps: z.array(z.strictObject({ stepId: z.string(), costMicroUsd: z.int().nonnegative() })),
    })
    .optional(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

/** `20261213T101502Z`: sortable and safe in a file name. */
export function fileTimestamp(date: Date): string {
  return date
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z')
    .replace(/[-:]/g, '');
}

export function evidenceFileName(awsStage: string, startedAt: Date): string {
  return `${awsStage}-${fileTimestamp(startedAt)}.json`;
}

/** Collects the evidence of one run and writes it after each change of substance. */
export class EvidenceRecorder {
  private evidence: Evidence;
  private readonly fileUrl: URL | undefined;

  constructor(
    initial: { awsStage: Evidence['awsStage']; tenant: string; startedAt: Date },
    /** `null` keeps the evidence in memory only (tests, dry runs). */
    directory: URL | null,
  ) {
    const iso = initial.startedAt.toISOString();
    this.evidence = {
      schemaVersion: 1,
      awsStage: initial.awsStage,
      tenant: initial.tenant,
      startedAt: iso,
      updatedAt: iso,
      outcome: 'running',
      stages: [],
      modelIds: [],
      unreportedModelCalls: [],
    };
    this.fileUrl =
      directory === null
        ? undefined
        : new URL(evidenceFileName(initial.awsStage, initial.startedAt), directory);
  }

  get current(): Evidence {
    return this.evidence;
  }

  get path(): string | undefined {
    return this.fileUrl?.pathname;
  }

  update(change: Partial<Omit<Evidence, 'schemaVersion' | 'awsStage' | 'tenant' | 'startedAt'>>): void {
    this.evidence = { ...this.evidence, ...change, updatedAt: new Date().toISOString() };
    this.write();
  }

  addStage(stage: StageEvidence): void {
    this.update({ stages: [...this.evidence.stages.filter((s) => s.number !== stage.number), stage] });
  }

  addModelIds(ids: readonly ModelIdEvidence[]): void {
    const key = (id: ModelIdEvidence) => `${id.source}|${id.where}|${id.modelId}`;
    const known = new Set(this.evidence.modelIds.map(key));
    const added: ModelIdEvidence[] = [];
    for (const id of ids) {
      if (known.has(key(id))) continue;
      known.add(key(id));
      added.push(id);
    }
    if (added.length > 0) this.update({ modelIds: [...this.evidence.modelIds, ...added] });
  }

  addUnreported(what: string): void {
    if (this.evidence.unreportedModelCalls.includes(what)) return;
    this.update({ unreportedModelCalls: [...this.evidence.unreportedModelCalls, what] });
  }

  private write(): void {
    if (this.fileUrl === undefined) return;
    // Parsed before writing: a file `docs/VERIFICATION.md` is filled from must have the stated shape.
    const checked = EvidenceSchema.parse(this.evidence);
    mkdirSync(new URL('./', this.fileUrl), { recursive: true });
    writeFileSync(this.fileUrl, `${JSON.stringify(checked, null, 2)}\n`);
  }
}
