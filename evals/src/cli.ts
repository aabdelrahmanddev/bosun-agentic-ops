import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import type { ModelBinding, ModelRole } from '@bosun/contracts';
import { type PriceTable, PriceTableSchema } from '@bosun/core';
import { loadStage, MODEL_PRICES, resolveStageName } from '@bosun/infra/lib/config.ts';
import { z } from 'zod';
import { BedrockConverseModel } from './bedrock.ts';
import { AGENT_KEYS, type AgentKey, AgentKeySchema } from './cases.ts';
import { findCredentialHint, NO_CREDENTIALS_MESSAGE } from './credentials.ts';
import { evaluate } from './evaluate.ts';
import type { ModelPort } from './model.ts';
import { renderSummary, resultFileName } from './report.ts';
import { type LoadedSuite, loadSuite } from './suite.ts';

/**
 * `npm run eval -w @bosun/evals -- --suite manifest-discrepancy [--agent extractor|investigator]
 *   [--model primary|fallback|<id>] [--repeat n] [--prices <file>] [--case <id>]... [--stage dev|demo]
 *   [--baseline <result file>]`
 *
 * Model ids come from the stage configuration (`infra/lib/config.ts`), the only place they are written; `--model`
 * picks the role's fallback for a qualification run and accepts no id the stage does not pin. Exit codes: 0 the
 * gate passed for every agent evaluated, 1 a gate failed, 2 nothing was evaluated (usage, configuration, or no
 * AWS credentials: in that case nothing was called).
 *
 * Prices are configuration, never code in the harness: `--prices <file>`, the git-ignored
 * `evals/prices.local.json`, or by default the table pinned with the model ids in `infra/lib/config.ts`, all in
 * core's `PriceTableSchema` (micro-USD per million tokens, keyed by model id).
 */

const EVALS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const USAGE = [
  'usage: npm run eval -w @bosun/evals -- --suite <name> [--agent extractor|investigator]',
  '         [--model primary|fallback|<model id>] [--repeat <1-10>] [--prices <file>] [--case <id>]...',
  '         [--stage <stage>] [--baseline <result file of the production version>]',
].join('\n');

export interface CliDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fileExists: (path: string) => boolean;
  readonly readText: (path: string) => string;
  readonly homeDir: string | undefined;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** Builds the model port for the stage's Region. Called only after credentials were found. */
  readonly createModel: (region: string) => Promise<ModelPort>;
  readonly writeResult: (fileName: string, content: string) => string;
}

class UsageError extends Error {
  override readonly name = 'UsageError';
}

const ROLE_OF: Readonly<Record<AgentKey, ModelRole>> = { extractor: 'extract', investigator: 'agent' };

/** The model a run uses for one agent: its role's primary, its fallback, or an id the stage pins for the role. */
export function selectModel(binding: ModelBinding, choice: string | undefined): string {
  if (choice === undefined || choice === 'primary') return binding.modelId;
  if (choice === 'fallback') return binding.fallbackModelId;
  if (choice === binding.modelId || choice === binding.fallbackModelId) return choice;
  throw new UsageError(
    `--model ${choice} is not pinned for this role in the stage configuration (pinned: ${binding.modelId}, ${binding.fallbackModelId}).`,
  );
}

const BaselineSchema = z.object({ metrics: z.object({ taskPassPct: z.number().min(0).max(100) }) });

interface Arguments {
  readonly suite: string;
  readonly agents: readonly AgentKey[];
  readonly model: string | undefined;
  readonly repeat: number;
  readonly prices: string | undefined;
  readonly cases: readonly string[];
  readonly stage: string | undefined;
  readonly baseline: string | undefined;
}

function parseArguments(argv: readonly string[]): Arguments | 'help' {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    allowPositionals: false,
    options: {
      suite: { type: 'string' },
      agent: { type: 'string' },
      model: { type: 'string' },
      repeat: { type: 'string' },
      prices: { type: 'string' },
      case: { type: 'string', multiple: true },
      stage: { type: 'string' },
      baseline: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help === true) return 'help';
  if (values.suite === undefined) throw new UsageError('--suite is required.');
  const agent = values.agent === undefined ? undefined : AgentKeySchema.safeParse(values.agent);
  if (agent !== undefined && !agent.success)
    throw new UsageError(`--agent must be one of ${AGENT_KEYS.join(', ')}.`);
  const repeat = Number(values.repeat ?? '3');
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10)
    throw new UsageError('--repeat must be 1 to 10.');
  return {
    suite: values.suite,
    agents: agent === undefined ? AGENT_KEYS : [agent.data],
    model: values.model,
    repeat,
    prices: values.prices,
    cases: values.case ?? [],
    stage: values.stage,
    baseline: values.baseline,
  };
}

/**
 * The price table: `--prices`, else `evals/prices.local.json` (for a table reconciled against an account's own
 * bill), else the table pinned with the model ids in `infra/lib/config.ts`.
 */
function loadPrices(path: string | undefined, deps: CliDeps): PriceTable {
  const fallback = resolve(EVALS_DIR, 'prices.local.json');
  const chosen = path ?? (deps.fileExists(fallback) ? fallback : undefined);
  if (chosen === undefined) return PriceTableSchema.parse(MODEL_PRICES);
  const parsed = PriceTableSchema.safeParse(JSON.parse(deps.readText(resolve(chosen))));
  if (!parsed.success)
    throw new UsageError(`${chosen} is not a price table: ${parsed.error.issues[0]?.message ?? ''}`);
  return parsed.data;
}

export async function main(argv: readonly string[], deps: CliDeps): Promise<number> {
  let args: Arguments | 'help';
  let suite: LoadedSuite;
  let prices: PriceTable;
  let plan: { agent: AgentKey; modelId: string }[];
  let stageName: string;
  let region: string;
  let baselineTaskPassPct: number | undefined;
  try {
    args = parseArguments(argv);
    if (args === 'help') {
      deps.out(USAGE);
      return 0;
    }
    const stage = loadStage(resolveStageName(args.stage, deps.env), deps.env);
    stageName = stage.config.stage;
    region = stage.config.region;
    const suiteDir = deps.fileExists(resolve(EVALS_DIR, 'suites', args.suite, 'suite.json'))
      ? resolve(EVALS_DIR, 'suites', args.suite)
      : resolve(args.suite);
    suite = loadSuite(suiteDir, stage.config.models);
    const model = args.model;
    plan = args.agents.map((agent) => ({
      agent,
      modelId: selectModel(stage.config.models[ROLE_OF[agent]], model),
    }));
    prices = loadPrices(args.prices, deps);
    const unpriced = plan.filter((entry) => !Object.hasOwn(prices.models, entry.modelId));
    if (unpriced.length > 0) {
      throw new UsageError(
        `The price table has no price for ${unpriced.map((entry) => entry.modelId).join(', ')}.`,
      );
    }
    if (args.baseline !== undefined) {
      baselineTaskPassPct = BaselineSchema.parse(JSON.parse(deps.readText(resolve(args.baseline)))).metrics
        .taskPassPct;
    }
  } catch (error) {
    deps.err(error instanceof Error ? error.message : String(error));
    if (error instanceof UsageError) deps.err(USAGE);
    return 2;
  }

  const hint = findCredentialHint(deps.env, deps.fileExists, deps.homeDir);
  if (!hint.found) {
    deps.err(NO_CREDENTIALS_MESSAGE);
    return 2;
  }
  let model: ModelPort;
  try {
    model = await deps.createModel(region);
  } catch (error) {
    deps.err(
      `AWS credentials from ${hint.source ?? 'the default chain'} could not be resolved: ${error instanceof Error ? error.message : String(error)}`,
    );
    deps.err(NO_CREDENTIALS_MESSAGE);
    return 2;
  }
  let allPassed = true;
  for (const entry of plan) {
    const report = await evaluate({
      suite,
      agent: entry.agent,
      modelId: entry.modelId,
      model,
      stage: stageName,
      repeat: args.repeat,
      prices,
      caseIds: args.cases,
      ...(baselineTaskPassPct === undefined ? {} : { baselineTaskPassPct }),
      onRun: ({ caseId, run, score }) =>
        deps.out(
          `  ${caseId} run ${run}: ${score.harnessError === undefined ? (score.passed ? 'pass' : 'fail') : `not scored (${score.harnessError})`}`,
        ),
    });
    const written = deps.writeResult(
      resultFileName(suite.name, entry.agent, entry.modelId, report.result.startedAt),
      `${JSON.stringify(report, null, 2)}\n`,
    );
    const cases = entry.agent === 'extractor' ? suite.extractor.cases : suite.investigator.cases;
    deps.out(renderSummary(report, cases));
    deps.out(`written: ${written}\n`);
    allPassed &&= report.gate.passed && !report.partial;
  }
  return allPassed ? 0 : 1;
}

function defaultDeps(): CliDeps {
  return {
    env: process.env,
    fileExists: existsSync,
    readText: (path) => readFileSync(path, 'utf8'),
    homeDir: homedir(),
    out: (text) => console.log(text),
    err: (text) => console.error(text),
    createModel: async (region) => {
      // One attempt per send: the adapter owns retries (see `bedrock.ts`).
      const client = new BedrockRuntimeClient({ region, maxAttempts: 1 });
      // Resolved here so that an unusable profile is reported before the first case, not as a harness error.
      await client.config.credentials();
      return new BedrockConverseModel({ client });
    },
    writeResult: (fileName, content) => {
      const dir = resolve(EVALS_DIR, 'results');
      mkdirSync(dir, { recursive: true });
      const path = resolve(dir, fileName);
      writeFileSync(path, content);
      return path;
    },
  };
}

// Runs only as the entry point, so tests can import `main` without starting an evaluation.
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main(process.argv.slice(2), defaultDeps()).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error);
      process.exitCode = 2;
    },
  );
}
