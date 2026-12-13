import { PlatformError, type TenantId } from '@bosun/contracts';
import type { z } from 'zod';
import type { Db } from '../db/db.ts';
import type { ModelPort, ModelRequest, ModelResponse } from '../ports/model.ts';
import { newId } from './ids.ts';

/**
 * Every model call the control plane makes for a tenant goes through here, so that its tokens are recorded
 * against the tenant (`model_calls`) whatever the call was for. The prompt and the answer are not recorded.
 */
export async function generateFor(
  db: Db,
  model: ModelPort,
  tenantId: TenantId,
  now: () => Date,
  request: ModelRequest,
): Promise<ModelResponse> {
  const response = await model.generate(request);
  await db.tenant(tenantId, (sql) =>
    sql.exec(
      `INSERT INTO model_calls (tenant_id, call_id, purpose, model_id, fallback, input_tokens, output_tokens, latency_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        tenantId,
        newId('mdl', now()),
        request.purpose,
        response.modelId,
        response.fallback,
        response.inputTokens,
        response.outputTokens,
        response.latencyMs,
      ],
    ),
  );
  return response;
}

/** Parses a model's answer. A schema in the request is a request, not a guarantee. */
export function parseModelOutput<Schema extends z.ZodType>(
  schema: Schema,
  response: ModelResponse,
): z.infer<Schema> {
  const parsed = schema.safeParse(response.output);
  if (!parsed.success) {
    throw new PlatformError('internal', 'The model did not answer in the expected form; try again.', {
      cause: parsed.error,
      details: { modelId: response.modelId },
    });
  }
  return parsed.data;
}
