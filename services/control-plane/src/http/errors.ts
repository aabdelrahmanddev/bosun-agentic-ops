import { type ErrorBody, isPlatformError, PlatformError } from '@bosun/contracts';
import type { FastifyBaseLogger } from 'fastify';
import { ZodError } from 'zod';

/**
 * Maps anything thrown by a handler to the contract's error body: a stable code, a message safe for a user, the
 * trace id, and never an internal detail. Validation issues name the field and the rule, not the value sent.
 */
export function toErrorResponse(
  error: unknown,
  traceId: string,
  log: FastifyBaseLogger,
): { status: number; body: ErrorBody } {
  if (isPlatformError(error)) {
    if (error.status >= 500) log.error({ err: error.cause ?? error, code: error.code }, error.message);
    return { status: error.status, body: error.toBody(traceId) };
  }
  if (error instanceof ZodError) {
    const issues = error.issues
      .slice(0, 20)
      .map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
    const platform = new PlatformError('validation', 'The request does not match the API contract.', {
      details: { issues },
    });
    return { status: platform.status, body: platform.toBody(traceId) };
  }
  const status = statusOf(error);
  if (status === 429) {
    return {
      status,
      body: new PlatformError('rate_limited', 'Too many requests for this tenant.').toBody(traceId),
    };
  }
  if (status !== undefined && status >= 400 && status < 500) {
    // Fastify's own refusals: malformed JSON, a body too large, an unsupported content type.
    const code = status === 404 ? 'not_found' : 'validation';
    return {
      status: status === 404 ? 404 : 400,
      body: new PlatformError(code, 'The request was refused.').toBody(traceId),
    };
  }
  log.error({ err: error }, 'unhandled error');
  return { status: 500, body: new PlatformError('internal', 'Something went wrong.').toBody(traceId) };
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('statusCode' in error)) return undefined;
  return typeof error.statusCode === 'number' ? error.statusCode : undefined;
}
