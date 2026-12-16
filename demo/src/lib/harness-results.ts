import { readdir, readFile } from 'node:fs/promises';
import { EvaluationResultSchema, Sha256HexSchema, VersionedRefSchema } from '@bosun/contracts';
import { z } from 'zod';

/**
 * The evaluation harness's own result files (`evals/results/`). A deployed stage cannot run the suite or record
 * its result yet (D-037), so the demo shows what the harness wrote when the presenter ran it on the stage's
 * pinned models. Only the fields the demo uses are read; the file is the harness's `EvaluationReport`
 * (`evals/src/report.ts`).
 */
export const HARNESS_RESULTS_DIR = new URL('../../../evals/results/', import.meta.url);

const HarnessReportSchema = z.object({
  suite: z.string(),
  /** The agent's `name@version`, the same ref a release bundle gives the agent. */
  agentRef: VersionedRefSchema,
  modelId: z.string(),
  /** Whether the run used the role's primary model or its fallback. */
  modelSlot: z.enum(['primary', 'fallback']),
  stage: z.string(),
  /**
   * The hash of the bundle the harness compiled from the repository's workflow sources: reports with the same
   * hash evaluated the same spec, SOPs, context pack and model ids. It never equals the platform's bundle hash,
   * because the harness compiles with inputs of its own (a fallback for every role, no pack policies or durable
   * limits, the demo tool catalogue), so it cannot tie a report to the version under evaluation.
   */
  bundleHash: Sha256HexSchema,
  partial: z.boolean(),
  gate: z.object({ passed: z.boolean() }),
  result: EvaluationResultSchema,
});
export type HarnessReport = z.infer<typeof HarnessReportSchema> & { readonly file: string };

/**
 * The reports of `suite` for `stage` that can stand for the model a version runs, newest first. A narrowed
 * (`--case`) run is not a verdict, and a `--model fallback` run qualifies the fallback, not the primary model the
 * bundle runs: both are skipped. So is a file that does not parse, since it is not evidence of anything. The
 * suite is checked inside the report, because the file-name prefix also matches a suite whose name extends it.
 */
export async function readHarnessReports(
  suite: string,
  stage: string,
  dir: URL = HARNESS_RESULTS_DIR,
): Promise<HarnessReport[]> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.startsWith(`${suite}-`) && name.endsWith('.json'));
  } catch {
    return [];
  }
  const reports: HarnessReport[] = [];
  for (const name of names) {
    const parsed = HarnessReportSchema.safeParse(parseJson(await readFile(new URL(name, dir), 'utf8')));
    if (!parsed.success) continue;
    const report = parsed.data;
    if (
      report.suite === suite &&
      report.stage === stage &&
      !report.partial &&
      report.modelSlot === 'primary'
    ) {
      reports.push({ ...report, file: name });
    }
  }
  return reports.sort(newestFirst);
}

export type HarnessSelection =
  /** One report per agent, all with one harness bundle hash: the newest such group that covers every agent. */
  | {
      readonly kind: 'result';
      readonly reports: readonly HarnessReport[];
      /** Per agent, its newest report when that is not in `reports`: built later, from other workflow sources. */
      readonly newer: readonly HarnessReport[];
      /** A shown report failed its gate, or an agent's newest report did, which an older pass must not hide. */
      readonly degraded: boolean;
    }
  /** No group of reports built from one set of workflow sources covers every agent. */
  | {
      readonly kind: 'none';
      /** The agents with no report in the newest group; every agent when there is no report at all. */
      readonly missing: readonly string[];
      /** The newest group's harness bundle hash; undefined when there is no report at all. */
      readonly newestBundleHash: string | undefined;
    };

/**
 * What stage 5 can show for a version whose bundle names the agents `agentRefs`. Reports with different harness
 * bundle hashes evaluated different workflows, so they are never shown as one result: the reports are grouped by
 * hash, and the newest group with a report for every agent is shown, each agent's newest report in it. Agents are
 * matched by `name@version`, the only identity a report shares with the platform's bundle; reports of other
 * agents do not count.
 */
export function selectHarnessReports(
  reports: readonly HarnessReport[],
  agentRefs: readonly string[],
): HarnessSelection {
  const agents = new Set(agentRefs);
  const candidates = reports.filter((report) => agents.has(report.agentRef)).sort(newestFirst);
  // Insertion order follows each group's newest report, so the groups come newest first.
  const groups = new Map<string, Map<string, HarnessReport>>();
  const newestOfAgent = new Map<string, HarnessReport>();
  for (const report of candidates) {
    const group = groups.get(report.bundleHash) ?? new Map<string, HarnessReport>();
    if (!group.has(report.agentRef)) group.set(report.agentRef, report);
    groups.set(report.bundleHash, group);
    if (!newestOfAgent.has(report.agentRef)) newestOfAgent.set(report.agentRef, report);
  }
  const covering = [...groups.values()].find((group) => agentRefs.every((ref) => group.has(ref)));
  if (covering === undefined) {
    const newest = [...groups][0];
    return {
      kind: 'none',
      missing: agentRefs.filter((ref) => !(newest?.[1].has(ref) ?? false)),
      newestBundleHash: newest?.[0],
    };
  }
  const shown = agentRefs.flatMap((ref) => {
    const report = covering.get(ref);
    return report === undefined ? [] : [report];
  });
  const newer = agentRefs.flatMap((ref) => {
    const report = newestOfAgent.get(ref);
    return report === undefined || report === covering.get(ref) ? [] : [report];
  });
  return {
    kind: 'result',
    reports: shown,
    newer,
    degraded: [...shown, ...newer].some((report) => !report.gate.passed),
  };
}

/** Newest first; the file name breaks a tie, so the order never depends on the directory listing. */
function newestFirst(left: HarnessReport, right: HarnessReport): number {
  const byTime = Date.parse(right.result.startedAt) - Date.parse(left.result.startedAt);
  return byTime === 0 ? left.file.localeCompare(right.file) : byTime;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
