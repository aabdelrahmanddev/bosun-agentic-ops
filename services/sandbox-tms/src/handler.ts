import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { z } from 'zod';
import { loadConfig } from './config.ts';
import { DataApiDb } from './data-api-db.ts';
import type { Logger } from './logger.ts';
import { createLogger } from './logger.ts';
import type { RouterDeps } from './router.ts';
import { dispatch } from './router.ts';
import { bundledSeed } from './seed.ts';

/**
 * The part of an API Gateway HTTP API event (payload format 2.0) this service reads. The claims are those of
 * a token the API's JWT authorizer has already verified; this code never sees or checks a signature.
 */
const EventSchema = z.object({
  rawPath: z.string(),
  queryStringParameters: z.record(z.string(), z.string()).optional(),
  body: z.string().optional(),
  isBase64Encoded: z.boolean().optional(),
  requestContext: z.object({
    requestId: z.string(),
    stage: z.string().optional(),
    http: z.object({ method: z.string() }),
    authorizer: z.object({ jwt: z.object({ claims: z.record(z.string(), z.unknown()) }) }).optional(),
  }),
});

export type HandlerDeps = RouterDeps & { readonly log: Logger; readonly now?: () => number };

export type LambdaHandler = (event: unknown) => Promise<APIGatewayProxyStructuredResultV2>;

const JSON_HEADERS = { 'content-type': 'application/json', 'cache-control': 'no-store' };

function respond(status: number, body: unknown): APIGatewayProxyStructuredResultV2 {
  return { statusCode: status, headers: JSON_HEADERS, body: JSON.stringify(body) };
}

/** With a named stage the path starts with the stage name; with the `$default` stage it does not. */
function withoutStage(rawPath: string, stage: string | undefined): string {
  if (stage === undefined || stage === '$default') return rawPath;
  const prefix = `/${stage}`;
  return rawPath === prefix || rawPath.startsWith(`${prefix}/`)
    ? rawPath.slice(prefix.length) || '/'
    : rawPath;
}

export function createHandler(deps: HandlerDeps): LambdaHandler {
  const now = deps.now ?? (() => Date.now());
  return async (rawEvent) => {
    const startedAt = now();
    const event = EventSchema.safeParse(rawEvent);
    if (!event.success) {
      // Not an HTTP API event in payload format 2.0: a wiring mistake, not a client error.
      deps.log.error('unsupported event', { issue: event.error.issues[0]?.path.join('.') ?? 'event' });
      return respond(500, { code: 'INTERNAL_ERROR', message: 'The request could not be completed.' });
    }

    const { requestContext, rawPath, body, isBase64Encoded, queryStringParameters } = event.data;
    const response = await dispatch(deps, {
      method: requestContext.http.method.toUpperCase(),
      path: withoutStage(rawPath, requestContext.stage),
      query: queryStringParameters ?? {},
      body:
        body !== undefined && isBase64Encoded === true ? Buffer.from(body, 'base64').toString('utf8') : body,
      claims: requestContext.authorizer?.jwt.claims,
    });

    // One line per request. Identifiers and outcome only: the route template instead of the path, and no body.
    const fields = {
      requestId: requestContext.requestId,
      method: requestContext.http.method,
      route: response.meta.route,
      operationId: response.meta.operationId,
      status: response.status,
      durationMs: now() - startedAt,
      dataset: response.meta.dataset,
      actor: response.meta.actor,
      errorCode: response.meta.errorCode,
      faultFired: response.meta.faultFired,
    };
    if (response.meta.failure === null) {
      deps.log.info('request', fields);
    } else {
      deps.log.error('request', {
        ...fields,
        errorName: response.meta.failure.name,
        errorMessage: response.meta.failure.message,
      });
    }
    return respond(response.status, response.body);
  };
}

function productionDeps(): HandlerDeps {
  const config = loadConfig(process.env);
  return {
    db: DataApiDb.fromConfig(config),
    sleep: (ms) => delay(ms),
    newId: (prefix) => `${prefix}_${randomUUID().replaceAll('-', '')}`,
    seedFor: bundledSeed,
    log: createLogger(),
  };
}

let configured: LambdaHandler | undefined;

/**
 * Lambda entry point. Dependencies are built on the first invocation and kept for the life of the instance.
 * A configuration error therefore fails every request loudly instead of being cached as a broken handler.
 */
export const handler: LambdaHandler = async (event) => {
  configured ??= createHandler(productionDeps());
  return configured(event);
};
