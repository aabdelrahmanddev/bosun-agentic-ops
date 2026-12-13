import { type ExecutorEnv, ExecutorEnvSchema } from '@bosun/contracts';
import { type PriceTable, PriceTableSchema } from '@bosun/core';
import { z } from 'zod';

/**
 * The executor's configuration: `ExecutorEnvSchema` as the infrastructure sets it, plus the model price table.
 *
 * Prices are configuration, never code (`libs/core/src/cost.ts`). The infrastructure does not set them yet,
 * so `BOSUN_MODEL_PRICES` is optional here; without it every model call is refused before it is made,
 * because a budget that cannot be checked is not enforced (fail closed).
 */
const PricesSchema = z
  .string()
  .optional()
  .transform((text, context): PriceTable | undefined => {
    if (text === undefined || text.trim() === '') return undefined;
    try {
      return PriceTableSchema.parse(JSON.parse(text));
    } catch {
      context.addIssue({ code: 'custom', message: 'BOSUN_MODEL_PRICES is not a price table' });
      return z.NEVER;
    }
  });

export const ExecutorConfigSchema = ExecutorEnvSchema.extend({ BOSUN_MODEL_PRICES: PricesSchema });
export type ExecutorConfig = ExecutorEnv & { readonly BOSUN_MODEL_PRICES: PriceTable | undefined };

export function loadExecutorConfig(source: NodeJS.ProcessEnv = process.env): ExecutorConfig {
  return ExecutorConfigSchema.parse(source);
}
