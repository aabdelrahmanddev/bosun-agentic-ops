import { type ExecutorEnv, ExecutorEnvSchema } from '@bosun/contracts';
import { type PriceTable, PriceTableSchema } from '@bosun/core';
import { z } from 'zod';

/**
 * The executor's configuration: `ExecutorEnvSchema` as the infrastructure sets it, with the model price table
 * parsed. Prices are configuration, never code (`libs/core/src/cost.ts`); the infrastructure sets them from the
 * table pinned in `infra/lib/config.ts`. A table that does not parse stops the function at start-up, because a
 * budget that cannot be checked is not enforced (fail closed).
 */
const PricesSchema = z
  .string()
  .min(2)
  .transform((text, context): PriceTable => {
    try {
      return PriceTableSchema.parse(JSON.parse(text));
    } catch {
      context.addIssue({ code: 'custom', message: 'BOSUN_MODEL_PRICES is not a price table' });
      return z.NEVER;
    }
  });

export const ExecutorConfigSchema = ExecutorEnvSchema.extend({ BOSUN_MODEL_PRICES: PricesSchema });
export type ExecutorConfig = Omit<ExecutorEnv, 'BOSUN_MODEL_PRICES'> & {
  readonly BOSUN_MODEL_PRICES: PriceTable;
};

export function loadExecutorConfig(source: NodeJS.ProcessEnv = process.env): ExecutorConfig {
  return ExecutorConfigSchema.parse(source);
}
