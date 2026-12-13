import {
  type Environment,
  MICRO_USD_PER_CENT,
  PlatformError,
  type RunCost,
  RunCostSchema,
  type RunEvent,
  type RunId,
} from '@bosun/contracts';
import { z } from 'zod';

/**
 * Cost of platform usage (§11.1, §11.3): tokens priced from a table, summed per step, run, workflow and
 * tenant, and the budget check that runs before a model call.
 *
 * Prices are configuration. The table is passed in by the caller, who reconciles it against the account's
 * cost report; no price appears in code. All amounts are whole micro-USD, rounded up, so a sum never
 * understates what a budget is compared with.
 */

const Price = z.int().nonnegative();

export const ModelPriceSchema = z.strictObject({
  /** Micro-USD per million input tokens: 3 USD per million is 3000000. */
  inputPerMillionTokens: Price,
  outputPerMillionTokens: Price,
  /** Tokens read from the prompt cache. Priced as input when absent. */
  cacheReadPerMillionTokens: Price.optional(),
  /** Tokens written to the prompt cache. Priced as input when absent. */
  cacheWritePerMillionTokens: Price.optional(),
});
export type ModelPrice = z.infer<typeof ModelPriceSchema>;

export const PriceTableSchema = z.strictObject({
  /** By model id, as invoked. */
  models: z.record(z.string().min(1), ModelPriceSchema),
  /** Micro-USD per governed tool call (the policy authorization and the gateway request). */
  toolCallMicroUsd: Price.default(0),
});
export type PriceTable = z.infer<typeof PriceTableSchema>;

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

const MILLION = 1_000_000n;

function tokens(count: number | undefined, what: string): bigint {
  if (count === undefined) return 0n;
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new PlatformError('validation', `${what} must be a whole number that is not negative.`);
  }
  return BigInt(count);
}

/**
 * The cost of one model call in micro-USD, rounded up. A model without a price is an error, not zero: a call
 * that cannot be priced cannot be held against a budget, so it must not be made.
 */
export function priceModelCall(table: PriceTable, modelId: string, usage: TokenUsage): number {
  const price = Object.hasOwn(table.models, modelId) ? table.models[modelId] : undefined;
  if (price === undefined) {
    throw new PlatformError('validation', `The price table has no price for the model "${modelId}".`);
  }
  // Exact integer arithmetic; the product of tokens and price can pass what a double holds exactly.
  const scaled =
    tokens(usage.inputTokens, 'inputTokens') * BigInt(price.inputPerMillionTokens) +
    tokens(usage.outputTokens, 'outputTokens') * BigInt(price.outputPerMillionTokens) +
    tokens(usage.cacheReadTokens, 'cacheReadTokens') *
      BigInt(price.cacheReadPerMillionTokens ?? price.inputPerMillionTokens) +
    tokens(usage.cacheWriteTokens, 'cacheWriteTokens') *
      BigInt(price.cacheWritePerMillionTokens ?? price.inputPerMillionTokens);
  const microUsd = (scaled + MILLION - 1n) / MILLION;
  if (microUsd > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new PlatformError('validation', 'The cost of the model call is out of range.');
  }
  return Number(microUsd);
}

/**
 * The most a model call can cost: every allowed token priced at the dearer of the input and output rates.
 * This is the amount to reserve before the call.
 */
export function worstCaseCallCost(table: PriceTable, modelId: string, maxTokens: number): number {
  const price = Object.hasOwn(table.models, modelId) ? table.models[modelId] : undefined;
  if (price === undefined) {
    throw new PlatformError('validation', `The price table has no price for the model "${modelId}".`);
  }
  const dearer = price.outputPerMillionTokens >= price.inputPerMillionTokens ? 'outputTokens' : 'inputTokens';
  return priceModelCall(table, modelId, { inputTokens: 0, outputTokens: 0, [dearer]: maxTokens });
}

// --- Budget -----------------------------------------------------------------------------------------

export type BudgetCheck =
  | { readonly ok: true; readonly remainingMicroUsd: number }
  | { readonly ok: false; readonly overMicroUsd: number };

/**
 * Whether a call that may cost `nextMicroUsd` fits a budget in whole US cents, given what was spent and what
 * other calls in flight have reserved. Exactly reaching the budget is allowed; passing it is not.
 */
export function checkBudget(budget: {
  readonly budgetUsdCents: number;
  readonly spentMicroUsd: number;
  /** Reserved by calls that have not reported their usage yet. */
  readonly reservedMicroUsd?: number;
  /** The most the next call can cost. */
  readonly nextMicroUsd: number;
}): BudgetCheck {
  const amounts = [
    budget.budgetUsdCents,
    budget.spentMicroUsd,
    budget.reservedMicroUsd ?? 0,
    budget.nextMicroUsd,
  ];
  if (amounts.some((amount) => !Number.isSafeInteger(amount) || amount < 0)) {
    throw new PlatformError('validation', 'Budget amounts must be whole numbers that are not negative.');
  }
  const limit = BigInt(budget.budgetUsdCents) * BigInt(MICRO_USD_PER_CENT);
  const committed =
    BigInt(budget.spentMicroUsd) + BigInt(budget.reservedMicroUsd ?? 0) + BigInt(budget.nextMicroUsd);
  return committed <= limit
    ? { ok: true, remainingMicroUsd: Number(limit - committed) }
    : { ok: false, overMicroUsd: Number(committed - limit) };
}

// --- Aggregation ------------------------------------------------------------------------------------

/** One priced unit of usage, as the executor records it for attribution. */
export interface UsageRecord {
  readonly tenantId: string;
  readonly environment: Environment;
  /** `name@version`. */
  readonly workflow: string;
  readonly runId: string;
  readonly stepId: string;
  readonly kind: 'model' | 'tool';
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costMicroUsd: number;
}

export type CostDimension = 'step' | 'run' | 'workflow' | 'tenant';

export interface CostTotal {
  /** The key of the group: `tenant`, `tenant/workflow`, `tenant/run` or `tenant/run/step`. */
  readonly key: string;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costMicroUsd: number;
}

function groupKey(record: UsageRecord, by: CostDimension): string {
  switch (by) {
    case 'tenant':
      return record.tenantId;
    case 'workflow':
      return `${record.tenantId}/${record.workflow}`;
    case 'run':
      return `${record.tenantId}/${record.runId}`;
    case 'step':
      return `${record.tenantId}/${record.runId}/${record.stepId}`;
  }
}

/** Sums usage records by step, run, workflow or tenant. Groups come back sorted by key. */
export function aggregateCost(records: readonly UsageRecord[], by: CostDimension): readonly CostTotal[] {
  const totals = new Map<string, CostTotal>();
  for (const record of records) {
    const key = groupKey(record, by);
    const total = totals.get(key) ?? {
      key,
      modelCalls: 0,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      costMicroUsd: 0,
    };
    totals.set(key, {
      key,
      modelCalls: total.modelCalls + (record.kind === 'model' ? 1 : 0),
      toolCalls: total.toolCalls + (record.kind === 'tool' ? 1 : 0),
      inputTokens: total.inputTokens + record.inputTokens,
      outputTokens: total.outputTokens + record.outputTokens,
      costMicroUsd: total.costMicroUsd + record.costMicroUsd,
    });
  }
  return [...totals.values()].sort((left, right) =>
    left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
  );
}

/**
 * The cost view of one run from its events: model calls at the cost the executor recorded, and tool calls
 * that reached the gateway at the table's price per call. Steps come back in order of their first event.
 */
export function runCostFromEvents(runId: RunId, events: readonly RunEvent[], table: PriceTable): RunCost {
  const steps = new Map<string, RunCost['steps'][number]>();
  const ordered = [...events]
    .filter((event) => event.runId === runId)
    .sort((left, right) => left.seq - right.seq);
  const seen = new Set<number>();
  for (const event of ordered) {
    // The same event delivered twice must not be counted twice.
    if (seen.has(event.seq)) continue;
    seen.add(event.seq);
    if (event.type !== 'model.called' && event.type !== 'tool.called') continue;
    const step = steps.get(event.stepId) ?? {
      stepId: event.stepId,
      modelCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      toolCalls: 0,
      costMicroUsd: 0,
    };
    if (event.type === 'model.called') {
      steps.set(event.stepId, {
        ...step,
        modelCalls: step.modelCalls + 1,
        inputTokens: step.inputTokens + event.inputTokens,
        outputTokens: step.outputTokens + event.outputTokens,
        costMicroUsd: step.costMicroUsd + event.costMicroUsd,
      });
    } else {
      steps.set(event.stepId, {
        ...step,
        toolCalls: step.toolCalls + 1,
        costMicroUsd: step.costMicroUsd + table.toolCallMicroUsd,
      });
    }
  }
  const list = [...steps.values()];
  return RunCostSchema.parse({
    runId,
    totalMicroUsd: list.reduce((sum, step) => sum + step.costMicroUsd, 0),
    steps: list,
  });
}
