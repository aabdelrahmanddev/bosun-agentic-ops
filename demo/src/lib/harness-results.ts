import { readdir, readFile } from 'node:fs/promises';
import { EvaluationResultSchema } from '@bosun/contracts';
import { z } from 'zod';

/**
 * The evaluation harness's own result files (`evals/results/`). A deployed stage cannot run the suite or record
 * its result yet (D-037), so the demo shows what the harness wrote when the presenter ran it on the stage's
 * pinned models. Only the fields the demo prints are read; the file is the harness's `EvaluationReport`.
 */
export const HARNESS_RESULTS_DIR = new URL('../../../evals/results/', import.meta.url);

const HarnessReportSchema = z.object({
  suite: z.string(),
  agent: z.string(),
  modelId: z.string(),
  stage: z.string(),
  bundleHash: z.string(),
  partial: z.boolean(),
  gate: z.object({ passed: z.boolean() }),
  result: EvaluationResultSchema,
});
export type HarnessReport = z.infer<typeof HarnessReportSchema> & { readonly file: string };

/**
 * The newest complete report per agent of `suite` for `stage`, newest first. A narrowed (`--case`) run is not a
 * verdict and is skipped; a file that does not parse is skipped too, since it is not evidence of anything.
 */
export async function newestHarnessReports(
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
    if (parsed.success && !parsed.data.partial && parsed.data.stage === stage) {
      reports.push({ ...parsed.data, file: name });
    }
  }
  reports.sort((a, b) => b.result.startedAt.localeCompare(a.result.startedAt));
  const newest = new Map<string, HarnessReport>();
  for (const report of reports) if (!newest.has(report.agent)) newest.set(report.agent, report);
  return [...newest.values()];
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
