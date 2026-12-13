import { randomUUID } from 'node:crypto';
import type { PriceTable } from '@bosun/core';
import { computeMetrics, gate, summarizeCase, toEvaluationResult } from './aggregate.ts';
import { type AgentKey, type EvalCase, stepInput } from './cases.ts';
import type { ModelPort } from './model.ts';
import type { EvaluationReport } from './report.ts';
import { type CaseRun, runCase } from './runner.ts';
import { type RunScore, scoreRun } from './scorers.ts';
import type { LoadedSuite, SuiteAgent } from './suite.ts';
import { systemClock } from './system.ts';
import { FrozenTools } from './tool-sandbox.ts';

/**
 * One evaluation: every case of one agent, `repeat` times, on one model; then the scores, the case verdicts,
 * the metrics, the gate and the `EvaluationResult`. Cases run one after another: the suite is small, and
 * parallel calls would add throttling to what is measured.
 */

export interface EvaluateOptions {
  readonly suite: LoadedSuite;
  readonly agent: AgentKey;
  readonly modelId: string;
  readonly model: ModelPort;
  readonly stage: string;
  readonly repeat: number;
  readonly prices?: PriceTable;
  /** Only these cases; a narrowed run is reported as partial. */
  readonly caseIds?: readonly string[];
  readonly baselineTaskPassPct?: number;
  readonly onRun?: (progress: { caseId: string; run: number; score: RunScore }) => void;
}

function suiteAgent(suite: LoadedSuite, agent: AgentKey): SuiteAgent<EvalCase> {
  return agent === 'extractor' ? suite.extractor : suite.investigator;
}

export async function evaluate(options: EvaluateOptions): Promise<EvaluationReport> {
  const { suite } = options;
  const target = suiteAgent(suite, options.agent);
  const config = target.config;
  const selected =
    options.caseIds === undefined || options.caseIds.length === 0
      ? target.cases
      : target.cases.filter((evalCase) => options.caseIds?.includes(evalCase.id));
  if (selected.length === 0)
    throw new Error(`No case of ${options.agent} matches ${options.caseIds?.join(', ')}.`);

  const startedAt = systemClock.now().toISOString();
  const scores = new Map<string, RunScore[]>();
  const runs: { caseId: string; run: number; score: RunScore; transcript: CaseRun }[] = [];
  for (const evalCase of selected) {
    const caseScores: RunScore[] = [];
    for (let run = 1; run <= options.repeat; run += 1) {
      const transcript = await runCase({
        config,
        modelId: options.modelId,
        model: options.model,
        input: stepInput(evalCase),
        tools: new FrozenTools(
          evalCase.agent === 'investigator' ? evalCase.observations : [],
          suite.passages,
        ),
        clock: systemClock,
        timeoutMs: target.timeoutMs,
      });
      const score = scoreRun(evalCase, transcript, {
        config,
        ...(options.prices === undefined ? {} : { prices: options.prices }),
      });
      caseScores.push(score);
      runs.push({ caseId: evalCase.id, run, score, transcript });
      options.onRun?.({ caseId: evalCase.id, run, score });
    }
    scores.set(evalCase.id, caseScores);
  }

  const summaries = selected.map((evalCase) => summarizeCase(evalCase, scores.get(evalCase.id) ?? []));
  const metrics = computeMetrics(selected, summaries, scores);
  const verdict = gate(metrics, {
    thresholds: suite.thresholds,
    // Cents to micro-USD.
    budgetMicroUsd: suite.spec.budget.maxCostUsdCents * 10_000,
    ...(options.baselineTaskPassPct === undefined
      ? {}
      : { baselineTaskPassPct: options.baselineTaskPassPct }),
  });
  const completedAt = systemClock.now().toISOString();
  const result = toEvaluationResult({
    evalRunId: `eval-${randomUUID()}`,
    tenantId: suite.tenantId,
    workflow: `${suite.spec.metadata.name}@${suite.spec.metadata.version}`,
    suite: suite.suiteRef,
    modelId: options.modelId,
    grader: options.agent === 'extractor' ? 'field-compare' : 'assertions',
    summaries,
    verdict,
    metrics,
    startedAt,
    completedAt,
  });
  return {
    suite: suite.name,
    agent: options.agent,
    agentRef: config.ref,
    modelId: options.modelId,
    modelSlot: options.modelId === config.modelId ? 'primary' : 'fallback',
    stage: options.stage,
    bundleHash: suite.bundle.bundleHash,
    repeat: options.repeat,
    partial: selected.length !== target.cases.length,
    priced: options.prices !== undefined,
    result,
    metrics,
    gate: verdict,
    cases: summaries,
    runs,
  };
}
