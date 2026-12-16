import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { PlatformError } from '@bosun/contracts';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Deps } from './deps.ts';
import { type AuthContext, authenticate } from './http/auth.ts';
import { toErrorResponse } from './http/errors.ts';
import { Router } from './http/router.ts';
import { traceIdOf } from './http/trace.ts';
import { registerRoutes } from './modules/routes.ts';
import type { StreamTiming } from './modules/runs/stream.ts';
import { createServices, type Services } from './services.ts';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set for `/api` requests by the authentication hook; null elsewhere. */
    auth: AuthContext | null;
    /** The trace id of the request, on every log line and in every error body. */
    traceId: string;
  }
}

/**
 * Whether the process may take traffic (`/readyz`): false until `main.ts` has migrated the registry and started
 * the workers, then true for the life of the process. The load balancer's target group checks it, so a task whose
 * migrations never succeed never becomes healthy and the deployment circuit breaker marks the deployment failed,
 * rolling back to the earlier deployment if there is one. It keeps traffic off such a task only while another task
 * is ready: a load balancer whose targets are all unhealthy sends requests to all of them, as on a first deployment
 * (D-039). It is deliberately not a deep check once ready: a registry blip would mark every task unhealthy at once,
 * and ECS would replace them all in the middle of the outage.
 */
export class Readiness {
  #ready = false;

  get ready(): boolean {
    return this.#ready;
  }

  markReady(): void {
    this.#ready = true;
  }
}

export interface AppOptions {
  readonly logger?: FastifyServerOptions['logger'];
  /** Set ready by the caller once the registry is migrated and the workers run; a new one starts not ready. */
  readonly readiness?: Readiness;
  /** Requests per minute and tenant on `/api`. */
  readonly rateLimitPerMinute?: number;
  /** How the run event stream polls; tests shorten it. */
  readonly streamTiming?: StreamTiming;
}

export interface App {
  readonly app: FastifyInstance;
  readonly router: Router;
  readonly services: Services;
  readonly readiness: Readiness;
}

const REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * Builds the HTTP service from injected dependencies. Nothing here reaches AWS or opens a connection: `main.ts`
 * wires the adapters, tests wire fakes and PGlite, and both get the same routes, hooks and error mapping.
 */
export async function buildApp(deps: Deps, options: AppOptions = {}): Promise<App> {
  const traceIds = new WeakMap<IncomingMessage, string>();
  const app = Fastify({
    logger: options.logger ?? false,
    // Proxies in front: CloudFront then the load balancer. Their address is not the client's.
    trustProxy: true,
    bodyLimit: 1_048_576,
    genReqId: (raw) => {
      const header = raw.headers['x-request-id'];
      const value = Array.isArray(header) ? header[0] : header;
      return value !== undefined && REQUEST_ID.test(value) ? value : randomUUID();
    },
    // Every log line of a request carries its trace id; bodies and headers are never logged.
    childLoggerFactory: (logger, bindings, childOptions, raw) => {
      const traceId = traceIdOf(raw.headers);
      traceIds.set(raw, traceId);
      return logger.child({ ...bindings, traceId }, childOptions);
    },
  });

  app.decorateRequest('auth', null);
  app.decorateRequest('traceId', '');

  app.addHook('onRequest', async (request, reply) => {
    request.traceId = traceIds.get(request.raw) ?? traceIdOf(request.headers);
    // Echoed so that a support request can quote the id every log line of this request carries.
    reply.header('x-request-id', request.id);
    if (request.url.startsWith('/api/')) {
      request.auth = await authenticate(deps.verifier, deps.db, request.headers.authorization);
    }
  });

  await app.register(helmet, {
    // The API answers JSON and event streams only; nothing it serves is a document a browser renders.
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
  });
  await app.register(rateLimit, {
    global: true,
    // After authentication, so that the limit is per tenant (from the verified membership), not per address.
    hook: 'preHandler',
    max: options.rateLimitPerMinute ?? 600,
    timeWindow: '1 minute',
    keyGenerator: (request) =>
      request.auth === null ? `ip:${request.ip}` : `tenant:${request.auth.tenant.tenantId}`,
    errorResponseBuilder: (_request, context) =>
      new PlatformError('rate_limited', `Too many requests for this tenant; retry in ${context.after}.`),
  });

  app.setErrorHandler((error, request, reply) => {
    const { status, body } = toErrorResponse(error, request.traceId, request.log);
    if (status === 429) void reply.header('retry-after', '60');
    return reply.status(status).send(body);
  });
  app.setNotFoundHandler((request, reply) => {
    const error = new PlatformError('not_found', 'There is no such resource.');
    return reply.status(error.status).send(error.toBody(request.traceId));
  });

  // Liveness for the container health check: the process is up. It touches nothing, so a database outage does not
  // make ECS replace healthy tasks.
  app.get('/health', { config: { rateLimit: false } }, async () => ({ status: 'ok' }));
  // Readiness for the load balancer's target group (see `Readiness`): the registry was migrated and the workers
  // started, once, in this process.
  const readiness = options.readiness ?? new Readiness();
  app.get('/readyz', { config: { rateLimit: false } }, async (_request, reply) =>
    readiness.ready ? { status: 'ready' } : reply.status(503).send({ status: 'not_ready' }),
  );

  const services = createServices(deps, app.log, options.streamTiming);
  const router = new Router(app, deps.db);
  registerRoutes(app, router, services, deps);
  return { app, router, services, readiness };
}
