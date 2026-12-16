import { type RunEvent, RunEventSchema } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import {
  aggregateCost,
  checkBudget,
  type PriceTable,
  PriceTableSchema,
  priceModelCall,
  runCostFromEvents,
  type UsageRecord,
  worstCaseCallCost,
} from '../src/index.ts';
import { OTHER_RUN_ID, RUN_ID, TENANT } from './support/fixtures.ts';

/** Invented prices for invented model ids: prices are configuration, and none belongs in a test either. */
const TABLE: PriceTable = PriceTableSchema.parse({
  models: {
    'model-small': { inputPerMillionTokens: 1_000_000, outputPerMillionTokens: 5_000_000 },
    'model-large': {
      inputPerMillionTokens: 3_000_000,
      outputPerMillionTokens: 15_000_000,
      cacheReadPerMillionTokens: 300_000,
      cacheWritePerMillionTokens: 3_750_000,
    },
    'model-input-heavy': { inputPerMillionTokens: 8_000_000, outputPerMillionTokens: 2_000_000 },
  },
  toolCallMicroUsd: 30,
});

describe('priceModelCall', () => {
  it('multiplies tokens by the price per million, in micro-USD', () => {
    expect(priceModelCall(TABLE, 'model-small', { inputTokens: 1_000_000, outputTokens: 0 })).toBe(1_000_000);
    expect(priceModelCall(TABLE, 'model-small', { inputTokens: 2000, outputTokens: 500 })).toBe(2000 + 2500);
    expect(priceModelCall(TABLE, 'model-large', { inputTokens: 12_000, outputTokens: 800 })).toBe(
      36_000 + 12_000,
    );
    expect(priceModelCall(TABLE, 'model-small', { inputTokens: 0, outputTokens: 0 })).toBe(0);
  });

  it('rounds up, so a sum of calls never understates the spend', () => {
    // One token at a millionth, or a third, of a micro-USD still costs a whole micro-USD.
    const table = PriceTableSchema.parse({
      models: { tiny: { inputPerMillionTokens: 1, outputPerMillionTokens: 333_333 } },
    });
    expect(priceModelCall(table, 'tiny', { inputTokens: 1, outputTokens: 0 })).toBe(1);
    expect(priceModelCall(table, 'tiny', { inputTokens: 0, outputTokens: 1 })).toBe(1);
    expect(priceModelCall(table, 'tiny', { inputTokens: 0, outputTokens: 4 })).toBe(2);
  });

  it('prices cache tokens at their own rate, or as input when the table has none', () => {
    const usage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    };
    expect(priceModelCall(TABLE, 'model-large', usage)).toBe(300_000 + 3_750_000);
    expect(priceModelCall(TABLE, 'model-small', usage)).toBe(2_000_000);
  });

  it('stays exact where a double would not', () => {
    const table = PriceTableSchema.parse({
      models: { dear: { inputPerMillionTokens: 75_000_000, outputPerMillionTokens: 75_000_000 } },
    });
    // 1e11 tokens at 75 USD per million: the product, 7.5e18, passes 2^53 before the division.
    expect(priceModelCall(table, 'dear', { inputTokens: 100_000_000_001, outputTokens: 0 })).toBe(
      7_500_000_000_075,
    );
  });

  it('refuses a model without a price, a negative or fractional token count, and a cost out of range', () => {
    expect(() => priceModelCall(TABLE, 'model-unknown', { inputTokens: 1, outputTokens: 1 })).toThrowError(
      /no price/,
    );
    expect(() => priceModelCall(TABLE, 'constructor', { inputTokens: 1, outputTokens: 1 })).toThrowError(
      /no price/,
    );
    expect(() => priceModelCall(TABLE, 'model-small', { inputTokens: -1, outputTokens: 0 })).toThrowError(
      /inputTokens/,
    );
    expect(() => priceModelCall(TABLE, 'model-small', { inputTokens: 0, outputTokens: 1.5 })).toThrowError(
      /outputTokens/,
    );
    expect(() =>
      priceModelCall(TABLE, 'model-large', { inputTokens: 0, outputTokens: Number.MAX_SAFE_INTEGER }),
    ).toThrowError(/out of range/);
  });

  it('refuses a price table with a fractional or negative price', () => {
    expect(
      PriceTableSchema.safeParse({ models: { m: { inputPerMillionTokens: 0.5, outputPerMillionTokens: 1 } } })
        .success,
    ).toBe(false);
    expect(
      PriceTableSchema.safeParse({ models: { m: { inputPerMillionTokens: 1, outputPerMillionTokens: -1 } } })
        .success,
    ).toBe(false);
    expect(PriceTableSchema.parse({ models: {} }).toolCallMicroUsd).toBe(0);
  });
});

describe('worstCaseCallCost', () => {
  it('prices every allowed token at the dearer rate of the model', () => {
    expect(worstCaseCallCost(TABLE, 'model-small', 4000)).toBe(20_000);
    expect(worstCaseCallCost(TABLE, 'model-input-heavy', 4000)).toBe(32_000);
    expect(() => worstCaseCallCost(TABLE, 'model-unknown', 4000)).toThrowError(/no price/);
  });

  it('is never below the real cost of a call within the token limit', () => {
    for (const [inputTokens, outputTokens] of [
      [4000, 0],
      [0, 4000],
      [1234, 2766],
      [3999, 1],
    ] as const) {
      for (const model of ['model-small', 'model-large', 'model-input-heavy']) {
        expect(worstCaseCallCost(TABLE, model, 4000)).toBeGreaterThanOrEqual(
          priceModelCall(TABLE, model, { inputTokens, outputTokens }),
        );
      }
    }
  });
});

describe('checkBudget', () => {
  it('allows a call that fits, exactly reaching the budget included', () => {
    expect(checkBudget({ budgetUsdCents: 100, spentMicroUsd: 400_000, nextMicroUsd: 100_000 })).toEqual({
      ok: true,
      remainingMicroUsd: 500_000,
    });
    expect(checkBudget({ budgetUsdCents: 100, spentMicroUsd: 900_000, nextMicroUsd: 100_000 })).toEqual({
      ok: true,
      remainingMicroUsd: 0,
    });
  });

  it('refuses a call that would pass the budget by one micro-USD', () => {
    expect(checkBudget({ budgetUsdCents: 100, spentMicroUsd: 900_000, nextMicroUsd: 100_001 })).toEqual({
      ok: false,
      overMicroUsd: 1,
    });
    expect(checkBudget({ budgetUsdCents: 0, spentMicroUsd: 0, nextMicroUsd: 1 })).toEqual({
      ok: false,
      overMicroUsd: 1,
    });
  });

  it('counts what calls in flight have reserved', () => {
    const base = { budgetUsdCents: 100, spentMicroUsd: 500_000, nextMicroUsd: 200_000 };
    expect(checkBudget({ ...base, reservedMicroUsd: 300_000 }).ok).toBe(true);
    expect(checkBudget({ ...base, reservedMicroUsd: 300_001 })).toEqual({ ok: false, overMicroUsd: 1 });
  });

  it('refuses amounts that are negative or not whole numbers instead of deciding on them', () => {
    const base = { budgetUsdCents: 100, spentMicroUsd: 0, nextMicroUsd: 0 };
    for (const bad of [
      { ...base, budgetUsdCents: -1 },
      { ...base, spentMicroUsd: 0.5 },
      { ...base, nextMicroUsd: Number.NaN },
      { ...base, reservedMicroUsd: Number.POSITIVE_INFINITY },
    ]) {
      expect(() => checkBudget(bad)).toThrowError(/whole numbers/);
    }
  });
});

const usage = (overrides: Partial<UsageRecord>): UsageRecord => ({
  tenantId: 'hanse',
  environment: 'test',
  workflow: 'manifest-discrepancy@1',
  runId: 'run-1',
  stepId: 'extract',
  kind: 'model',
  inputTokens: 1000,
  outputTokens: 100,
  costMicroUsd: 1500,
  ...overrides,
});

describe('aggregateCost', () => {
  const records: UsageRecord[] = [
    usage({}),
    usage({ inputTokens: 500, outputTokens: 50, costMicroUsd: 750 }),
    usage({ stepId: 'investigate', costMicroUsd: 9000, inputTokens: 2000, outputTokens: 600 }),
    usage({ stepId: 'investigate', kind: 'tool', inputTokens: 0, outputTokens: 0, costMicroUsd: 30 }),
    usage({ runId: 'run-2', costMicroUsd: 1400 }),
    usage({ workflow: 'rate-audit@3', runId: 'run-3', stepId: 'audit', costMicroUsd: 100 }),
    usage({ tenantId: 'northwind', runId: 'run-1', costMicroUsd: 7 }),
  ];

  it('sums by step', () => {
    expect(aggregateCost(records, 'step')).toEqual([
      {
        key: 'hanse/run-1/extract',
        modelCalls: 2,
        toolCalls: 0,
        inputTokens: 1500,
        outputTokens: 150,
        costMicroUsd: 2250,
      },
      {
        key: 'hanse/run-1/investigate',
        modelCalls: 1,
        toolCalls: 1,
        inputTokens: 2000,
        outputTokens: 600,
        costMicroUsd: 9030,
      },
      {
        key: 'hanse/run-2/extract',
        modelCalls: 1,
        toolCalls: 0,
        inputTokens: 1000,
        outputTokens: 100,
        costMicroUsd: 1400,
      },
      {
        key: 'hanse/run-3/audit',
        modelCalls: 1,
        toolCalls: 0,
        inputTokens: 1000,
        outputTokens: 100,
        costMicroUsd: 100,
      },
      {
        key: 'northwind/run-1/extract',
        modelCalls: 1,
        toolCalls: 0,
        inputTokens: 1000,
        outputTokens: 100,
        costMicroUsd: 7,
      },
    ]);
  });

  it('sums by run, workflow and tenant, and never mixes two tenants', () => {
    expect(aggregateCost(records, 'run').map(({ key, costMicroUsd }) => [key, costMicroUsd])).toEqual([
      ['hanse/run-1', 11_280],
      ['hanse/run-2', 1400],
      ['hanse/run-3', 100],
      ['northwind/run-1', 7],
    ]);
    expect(aggregateCost(records, 'workflow').map(({ key, costMicroUsd }) => [key, costMicroUsd])).toEqual([
      ['hanse/manifest-discrepancy@1', 12_680],
      ['hanse/rate-audit@3', 100],
      ['northwind/manifest-discrepancy@1', 7],
    ]);
    expect(aggregateCost(records, 'tenant').map(({ key, costMicroUsd }) => [key, costMicroUsd])).toEqual([
      ['hanse', 12_780],
      ['northwind', 7],
    ]);
  });

  it('gives the same totals at every level and for any order of the records', () => {
    const total = (by: 'step' | 'run' | 'workflow' | 'tenant') =>
      aggregateCost(records, by).reduce((sum, group) => sum + group.costMicroUsd, 0);
    expect(new Set([total('step'), total('run'), total('workflow'), total('tenant')])).toEqual(
      new Set([12_787]),
    );
    expect(aggregateCost([...records].reverse(), 'step')).toEqual(aggregateCost(records, 'step'));
    expect(aggregateCost([], 'run')).toEqual([]);
  });
});

describe('runCostFromEvents', () => {
  const base = {
    tenantId: TENANT,
    environment: 'test',
    runId: RUN_ID,
    traceId: 'trace-1',
    time: '2026-12-13T10:15:00.000Z',
  };
  const model = (seq: number, stepId: string, costMicroUsd: number): RunEvent =>
    RunEventSchema.parse({
      ...base,
      seq,
      stepId,
      type: 'model.called',
      modelId: 'model-small',
      modelRole: 'extract',
      fallback: false,
      inputTokens: 1000,
      outputTokens: 100,
      latencyMs: 800,
      costMicroUsd,
    });
  const toolCall = (seq: number, stepId: string, overrides: Record<string, unknown> = {}): RunEvent =>
    RunEventSchema.parse({
      ...base,
      seq,
      stepId,
      type: 'tool.called',
      tool: 'tms___getShipment',
      lane: 'agent',
      decision: 'allowed',
      outcome: 'succeeded',
      latencyMs: 40,
      ...overrides,
    });
  const events = [
    model(2, 'extract', 1500),
    toolCall(4, 'investigate'),
    model(5, 'investigate', 9000),
    toolCall(6, 'investigate'),
    model(7, 'investigate', 4000),
    RunEventSchema.parse({
      ...base,
      seq: 1,
      type: 'step.started',
      stepId: 'extract',
      kind: 'agent',
      attempt: 1,
    }),
  ];

  it('sums model calls at their recorded cost and tool calls at the price per call, per step', () => {
    expect(runCostFromEvents(RUN_ID, events, TABLE)).toEqual({
      runId: RUN_ID,
      totalMicroUsd: 14_560,
      steps: [
        {
          stepId: 'extract',
          modelCalls: 1,
          inputTokens: 1000,
          outputTokens: 100,
          toolCalls: 0,
          costMicroUsd: 1500,
        },
        {
          stepId: 'investigate',
          modelCalls: 2,
          inputTokens: 2000,
          outputTokens: 200,
          toolCalls: 2,
          costMicroUsd: 13_060,
        },
      ],
    });
  });

  it('counts an event delivered twice once, in any order, and ignores other runs', () => {
    const expected = runCostFromEvents(RUN_ID, events, TABLE);
    const noisy = [...events, ...events, model(9, 'extract', 999_999)].reverse();
    noisy[0] = RunEventSchema.parse({ ...noisy[0], runId: OTHER_RUN_ID });
    expect(runCostFromEvents(RUN_ID, noisy, TABLE)).toEqual(expected);
    expect(runCostFromEvents(OTHER_RUN_ID, events, TABLE)).toEqual({
      runId: OTHER_RUN_ID,
      totalMicroUsd: 0,
      steps: [],
    });
  });
});
