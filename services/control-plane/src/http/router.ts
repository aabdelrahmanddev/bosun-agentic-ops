import { createHash } from 'node:crypto';
import {
  type AnyRouteName,
  allRoutes,
  canonicalJson,
  JsonValueSchema,
  PlatformError,
} from '@bosun/contracts';
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/db.ts';
import type { AuthContext } from './auth.ts';

/**
 * Registers the routes of the contract's table. Each handler parses its own params, query and body with the
 * route's schemas (so their types are exact), and the registrar parses every response with the route's response
 * schema before it is sent: a handler cannot answer outside the contract. Role checks run before the handler.
 */

export type RouteResult<Name extends AnyRouteName> = z.input<(typeof allRoutes)[Name]['response']>;

export interface RouteContext {
  readonly auth: AuthContext;
  readonly request: FastifyRequest;
  readonly reply: FastifyReply;
  readonly log: FastifyBaseLogger;
  readonly traceId: string;
  /** Aborts when the client goes away, so that work on its behalf can stop. */
  readonly signal: AbortSignal;
}

/** `any` lets every member in; otherwise the caller needs at least one of the roles. */
export type RoleRule = 'any' | readonly string[];

export interface RouteOptions {
  readonly roles: RoleRule;
  /**
   * An alternative answer for `Accept: text/event-stream`. It writes to the raw response itself (after
   * `reply.hijack()`); the JSON handler answers every other request.
   */
  readonly stream?: (context: RouteContext) => Promise<void>;
}

export class Router {
  readonly #app: FastifyInstance;
  readonly #db: Db;
  readonly #registered = new Set<AnyRouteName>();

  constructor(app: FastifyInstance, db: Db) {
    this.#app = app;
    this.#db = db;
  }

  get registered(): ReadonlySet<AnyRouteName> {
    return this.#registered;
  }

  route<Name extends AnyRouteName>(
    name: Name,
    options: RouteOptions,
    handler: (context: RouteContext) => Promise<RouteResult<Name>>,
  ): void {
    const definition = allRoutes[name];
    if (this.#registered.has(name)) throw new Error(`Route ${name} is registered twice.`);
    this.#registered.add(name);
    this.#app.route({
      method: definition.method,
      url: definition.path,
      handler: async (request, reply) => {
        const auth = request.auth;
        if (auth === null) throw new PlatformError('unauthenticated', 'A bearer token is required.');
        authorize(options.roles, auth);
        const context: RouteContext = {
          auth,
          request,
          reply,
          log: request.log,
          traceId: request.traceId,
          signal: abortOnClose(reply),
        };
        if (options.stream !== undefined && wantsEventStream(request)) {
          await options.stream(context);
          return reply;
        }
        const run = async () => definition.response.parse(await handler(context));
        const key = idempotencyKey(request);
        const result =
          key === undefined || definition.method === 'GET'
            ? await run()
            : await this.#idempotent(name, key, auth, request.body, run);
        return reply.status(200).send(result);
      },
    });
  }

  /** Replays the stored answer of a write repeated with the same Idempotency-Key, and refuses one with another body. */
  async #idempotent(
    name: AnyRouteName,
    key: string,
    auth: AuthContext,
    body: unknown,
    run: () => Promise<unknown>,
  ): Promise<unknown> {
    const requestHash = createHash('sha256')
      .update(canonicalJson(JsonValueSchema.parse(body ?? null)))
      .digest('hex');
    const stored = await this.#db.tenant(auth.tenant.tenantId, (sql) =>
      sql.maybe(
        z.object({ request_hash: z.string(), user_id: z.string(), response: z.unknown() }),
        'SELECT request_hash, user_id, response FROM api_idempotency WHERE route = $1 AND idempotency_key = $2',
        [name, key],
      ),
    );
    if (stored !== undefined) {
      if (stored.request_hash !== requestHash || stored.user_id !== auth.userId) {
        throw new PlatformError('idempotency_conflict', 'This Idempotency-Key was used for another request.');
      }
      return stored.response;
    }
    const result = await run();
    await this.#db.tenant(auth.tenant.tenantId, (sql) =>
      sql.exec(
        `INSERT INTO api_idempotency (tenant_id, route, idempotency_key, user_id, request_hash, status, response)
         VALUES ($1, $2, $3, $4, $5, 200, $6) ON CONFLICT DO NOTHING`,
        [auth.tenant.tenantId, name, key, auth.userId, requestHash, JSON.stringify(result)],
      ),
    );
    return result;
  }
}

export function authorize(rule: RoleRule, auth: AuthContext): void {
  if (rule === 'any') return;
  if (!rule.some((role) => auth.membership.roles.includes(role))) {
    throw new PlatformError('forbidden', 'Your role does not allow this.', {
      details: { requires: [...rule] },
    });
  }
}

function wantsEventStream(request: FastifyRequest): boolean {
  return (request.headers.accept ?? '').toLowerCase().includes('text/event-stream');
}

function idempotencyKey(request: FastifyRequest): string | undefined {
  const value = request.headers['idempotency-key'];
  const key = Array.isArray(value) ? value[0] : value;
  if (key === undefined) return undefined;
  if (!/^[A-Za-z0-9_.:-]{8,128}$/.test(key)) {
    throw new PlatformError('validation', 'Idempotency-Key must be 8 to 128 letters, digits or "_.:-".');
  }
  return key;
}

/** The response closing before it was finished means the client went away. */
function abortOnClose(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  reply.raw.once('close', () => {
    if (!reply.raw.writableFinished) controller.abort();
  });
  return controller.signal;
}
