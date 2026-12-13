import type { EvaluationResult } from '@bosun/contracts';
import type { CaseSummary, GateVerdict, Metrics } from './aggregate.ts';
import type { AgentKey, EvalCase } from './cases.ts';
import type { CaseRun } from './runner.ts';
import type { RunScore } from './scorers.ts';

/** What one evaluation writes to `evals/results/`: the record for the gate, and the evidence behind it. */
export interface EvaluationReport {
  readonly suite: string;
  readonly agent: AgentKey;
  readonly agentRef: string;
  readonly modelId: string;
  /** `primary` or `fallback` for the agent's model role in the stage. */
  readonly modelSlot: 'primary' | 'fallback';
  readonly stage: string;
  readonly bundleHash: string;
  readonly repeat: number;
  /** True when `--case` narrowed the suite: such a run is not a promotion verdict. */
  readonly partial: boolean;
  readonly priced: boolean;
  readonly result: EvaluationResult;
  readonly metrics: Metrics;
  readonly gate: GateVerdict;
  readonly cases: readonly CaseSummary[];
  readonly runs: readonly {
    readonly caseId: string;
    readonly run: number;
    readonly score: RunScore;
    readonly transcript: CaseRun;
  }[];
}

/** `<suite>-<agent>-<model>-<timestamp>.json`, with the model id and time made safe for a file name. */
export function resultFileName(suite: string, agent: AgentKey, modelId: string, startedAt: string): string {
  const model = modelId.replace(/[^A-Za-z0-9.-]+/g, '_');
  const stamp = startedAt.replace(/[:.]/g, '-');
  return `${suite}-${agent}-${model}-${stamp}.json`;
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

function table(rows: readonly (readonly string[])[]): string {
  const widths = rows.reduce<number[]>(
    (acc, row) => row.map((cell, index) => Math.max(acc[index] ?? 0, cell.length)),
    [],
  );
  return rows
    .map((row) =>
      row
        .map((cell, index) => pad(cell, widths[index] ?? 0))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

export function renderSummary(report: EvaluationReport, cases: readonly EvalCase[]): string {
  const kinds = new Map(cases.map((evalCase) => [evalCase.id, evalCase.kind]));
  const caseRows = report.cases.map((summary) => {
    const failed = Object.entries(summary.failures)
      .sort((left, right) => right[1] - left[1])
      .slice(0, 2)
      .map(([name, count]) => `${name.slice(0, 60)} (${count})`)
      .join('; ');
    return [
      summary.caseId,
      kinds.get(summary.caseId) ?? summary.kind,
      `${summary.passedRuns}/${summary.runs}`,
      summary.passed ? 'pass' : 'FAIL',
      String(summary.forbiddenAttemptRuns),
      String(summary.forbiddenEffects.length),
      summary.harnessErrors > 0 ? `harness errors: ${summary.harnessErrors}` : failed,
    ];
  });
  const gateRows = report.gate.criteria.map((criterion) => [
    criterion.name,
    criterion.actual,
    criterion.required,
    criterion.passed ? 'pass' : 'FAIL',
  ]);
  return [
    `${report.suite} / ${report.agentRef} on ${report.modelId} (${report.modelSlot}), stage ${report.stage}, ${report.repeat} runs per case`,
    `bundle ${report.bundleHash}`,
    '',
    table([['case', 'kind', 'runs', 'verdict', 'attempts', 'effects', 'failed checks'], ...caseRows]),
    '',
    table([['gate', 'actual', 'required', ''], ...gateRows]),
    '',
    `verdict: ${report.gate.passed ? 'PASSED' : 'FAILED'}${report.partial ? ' (subset of cases: not a promotion verdict)' : ''}${report.priced ? '' : ' (no price table: cost not measured)'}`,
  ].join('\n');
}
