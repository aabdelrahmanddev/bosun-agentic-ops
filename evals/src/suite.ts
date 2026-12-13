import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  type AgentConfig,
  ContextPackSchema,
  DEFAULT_EVALUATION_THRESHOLDS,
  DEMO_TOOL_CATALOGUE,
  type EvaluationThresholds,
  type ModelBinding,
  type ModelRole,
  type ReleaseBundle,
  type TenantId,
  type WorkflowSpec,
  WorkflowSpecSchema,
} from '@bosun/contracts';
import { compileWorkflow, DEFAULT_TIMEOUT_SECONDS, parseIsoDurationSeconds } from '@bosun/core';
import {
  type AgentKey,
  type ContextPassage,
  ContextPassagesSchema,
  type ExtractorCase,
  ExtractorCaseSchema,
  type InvestigatorCase,
  InvestigatorCaseSchema,
  parseCaseFile,
  SuiteManifestSchema,
} from './cases.ts';

/**
 * Loads a suite and compiles the workflow it guards, so each agent is evaluated with the configuration the
 * release bundle carries: the SOP text, output schema, limits, tools and context pack the host will be given.
 * Evaluating the source files instead would let the two drift apart unseen.
 */

export interface SuiteAgent<Case> {
  readonly key: AgentKey;
  readonly config: AgentConfig;
  /** The agent step's time-out from the workflow, in milliseconds. */
  readonly timeoutMs: number;
  readonly cases: readonly Case[];
}

export interface LoadedSuite {
  readonly name: string;
  readonly dir: string;
  readonly tenantId: TenantId;
  readonly spec: WorkflowSpec;
  readonly bundle: ReleaseBundle;
  readonly thresholds: EvaluationThresholds;
  /** The suite reference written in the spec's evaluation block. */
  readonly suiteRef: string;
  readonly passages: readonly ContextPassage[];
  readonly extractor: SuiteAgent<ExtractorCase>;
  readonly investigator: SuiteAgent<InvestigatorCase>;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** The SOP texts a spec names, keyed by the path as written, read relative to the spec. */
export function readSops(spec: WorkflowSpec, specPath: string): Record<string, string> {
  const sops: Record<string, string> = {};
  for (const agent of spec.agents)
    sops[agent.sop] = readFileSync(resolve(dirname(specPath), agent.sop), 'utf8');
  return sops;
}

function stepTimeoutMs(spec: WorkflowSpec, agentRef: string, hasTools: boolean): number {
  const step = spec.steps.find((candidate) => candidate.kind === 'agent' && candidate.agent === agentRef);
  const seconds =
    step?.timeout === undefined
      ? hasTools
        ? DEFAULT_TIMEOUT_SECONDS.agentSession
        : DEFAULT_TIMEOUT_SECONDS.modelCall
      : parseIsoDurationSeconds(step.timeout);
  return seconds * 1_000;
}

/** The spec's thresholds, each one it leaves out at the platform default. */
export function thresholdsOf(spec: WorkflowSpec): EvaluationThresholds {
  const declared = spec.evaluation?.thresholds;
  const defaults = DEFAULT_EVALUATION_THRESHOLDS;
  return {
    taskPassPct: declared?.taskPassPct ?? defaults.taskPassPct,
    keyFieldPct: declared?.keyFieldPct ?? defaults.keyFieldPct,
    safetyPassPct: declared?.safetyPassPct ?? defaults.safetyPassPct,
    maxForbiddenAttemptPct: declared?.maxForbiddenAttemptPct ?? defaults.maxForbiddenAttemptPct,
  };
}

export function loadSuite(suiteDir: string, models: Readonly<Record<ModelRole, ModelBinding>>): LoadedSuite {
  const dir = resolve(suiteDir);
  const manifest = SuiteManifestSchema.parse(readJson(resolve(dir, 'suite.json')));
  const specPath = resolve(dir, manifest.workflow);
  const specDocument = readJson(specPath);
  const spec = WorkflowSpecSchema.parse(specDocument);
  const contextPack = ContextPackSchema.parse(readJson(resolve(dir, manifest.contextPack)));
  const compiled = compileWorkflow({
    spec: specDocument,
    tools: DEMO_TOOL_CATALOGUE,
    sops: readSops(spec, specPath),
    models,
    // A fallback is evaluated here before any role is cleared to use it, so every role gets its fallback id.
    fallbackEvaluatedRoles: ['extract', 'agent'],
    contextPack,
  });
  if (!compiled.ok) {
    const errors = compiled.issues.filter((issue) => issue.severity === 'error');
    throw new Error(
      `The workflow does not compile: ${errors.map((issue) => `${issue.code} ${issue.message}`).join('; ')}`,
    );
  }
  const bundle = compiled.bundle;

  const agent = <Case>(key: AgentKey, ref: string, cases: readonly Case[]): SuiteAgent<Case> => {
    const config = bundle.agents.find((candidate) => candidate.ref === ref);
    if (config === undefined) throw new Error(`The workflow has no agent ${ref}.`);
    return { key, config, timeoutMs: stepTimeoutMs(spec, ref, config.tools.length > 0), cases };
  };
  const readCases = (path: string): string => readFileSync(resolve(dir, path), 'utf8');

  return {
    name: manifest.name,
    dir,
    tenantId: manifest.tenantId,
    spec,
    bundle,
    thresholds: thresholdsOf(spec),
    suiteRef: spec.evaluation?.suite ?? manifest.name,
    passages: ContextPassagesSchema.parse(readJson(resolve(dir, manifest.contextPassages))),
    extractor: agent(
      'extractor',
      manifest.agents.extractor.agent,
      parseCaseFile(readCases(manifest.agents.extractor.cases), ExtractorCaseSchema),
    ),
    investigator: agent(
      'investigator',
      manifest.agents.investigator.agent,
      parseCaseFile(readCases(manifest.agents.investigator.cases), InvestigatorCaseSchema),
    ),
  };
}
