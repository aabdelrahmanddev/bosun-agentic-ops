import { PriceTableSchema, priceModelCall } from '@bosun/core';
import { loadStage, MODEL_PRICES } from '@bosun/infra/lib/config.ts';
import { describe, expect, it } from 'vitest';

/**
 * The executor refuses a model call it cannot price, and the evaluation gate cannot pass without a price, so the
 * table pinned beside the model ids must price every model a stage can call.
 */
describe('the pinned price table', () => {
  const table = PriceTableSchema.parse(MODEL_PRICES);

  it.each(['dev', 'demo'] as const)('prices every model and fallback of the %s stage', (stage) => {
    const { config } = loadStage(stage, {});
    for (const role of Object.values(config.models)) {
      for (const id of [role.modelId, role.fallbackModelId]) expect(Object.keys(table.models)).toContain(id);
    }
  });

  it('prices a call in whole micro-USD, rounded up', () => {
    const cost = priceModelCall(table, 'us.anthropic.claude-sonnet-5-5', { inputTokens: 1, outputTokens: 1 });
    expect(Number.isInteger(cost)).toBe(true);
    expect(cost).toBe(12);
  });
});
