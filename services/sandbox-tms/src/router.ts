import { z } from 'zod';
import type { Principal, RouteScope } from './auth.ts';
import { authenticate, requireScope, SCOPE_ACCESS, SCOPE_ADMIN } from './auth.ts';
import type { Db } from './db.ts';
import type { ValidationIssue } from './errors.ts';
import { TmsError } from './errors.ts';
import { listChangeLog } from './operations/admin-change-log.ts';
import { listFaults, putFault } from './operations/admin-faults.ts';
import { resetDataset } from './operations/admin-reset.ts';
import { cancelShipment } from './operations/cancel-shipment.ts';
import { correctWeight } from './operations/correct-weight.ts';
import { createException } from './operations/create-exception.ts';
import { findChange } from './operations/find-change.ts';
import { getShipment } from './operations/get-shipment.ts';
import { listContainerEvents } from './operations/list-container-events.ts';
import { postCharge } from './operations/post-charge.ts';
import type { CallContext, IdPrefix, OperationResult } from './operations/support.ts';
import { voidCharge } from './operations/void-charge.ts';
import type { ErrorBody, ToolOperationId } from './schemas.ts';
import { ChangeLogQuerySchema, PutFaultRequestSchema, toolOperations } from './schemas.ts';
import type { Seed } from './seed.ts';

export interface RouterDeps {
  readonly db: Db;
  readonly sleep: (ms: number) => Promise<void>;
  readonly newId: (prefix: IdPrefix) => string;
  /** The seed a reset restores for a dataset, or undefined when the dataset has none. */
  readonly seedFor: (dataset: string) => Seed | undefined;
}

export interface HttpRequest {
  readonly method: string;
  /** The path without any stage prefix, for example `/shipments/HF-SEA-10023`. */
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly body: string | undefined;
  /** Claims of the token the JWT authorizer verified, or undefined when the request carried none. */
  readonly claims: Readonly<Record<string, unknown>> | undefined;
}

/** What the request log line is built from. It holds identifiers and outcomes, never payloads. */
export interface ResponseMeta {
  route: string | null;
  operationId: string | null;
  dataset: string | null;
  actor: string | null;
  errorCode: string | null;
  faultFired: boolean;
  /** Name and message of an unexpected error, for the log only. The client gets a bare 500. */
  failure: { readonly name: string; readonly message: string } | null;
}

export interface HttpResponse {
  readonly status: number;
  readonly body: unknown;
  readonly meta: Readonly<ResponseMeta>;
}

interface RawInput {
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly body: unknown;
}

interface Route {
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly segments: readonly string[];
  readonly scope: RouteScope;
  readonly handle: (deps: RouterDeps, ctx: CallContext, raw: RawInput) => Promise<OperationResult<unknown>>;
}

const MAX_BODY_BYTES = 64 * 1024;

/**
 * Binds a route to the schema of its input, so that an operation only ever sees parsed values. The schema
 * covers path parameters, query and body together; issue paths therefore start with `params.`, `query.` or
 * `body.` and tell the caller where the problem is.
 */
function route<S extends z.ZodType>(spec: {
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly scope: RouteScope;
  readonly input: S;
  readonly run: (deps: RouterDeps, ctx: CallContext, input: z.output<S>) => Promise<OperationResult<unknown>>;
}): Route {
  return {
    operationId: spec.operationId,
    method: spec.method,
    path: spec.path,
    segments: spec.path.split('/').slice(1),
    scope: spec.scope,
    handle: (deps, ctx, raw) => {
      const parsed = spec.input.safeParse(raw);
      if (!parsed.success) {
        const issues: ValidationIssue[] = parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        }));
        throw new TmsError(400, 'VALIDATION_FAILED', 'The request is not valid.', { issues });
      }
      return spec.run(deps, ctx, parsed.data);
    },
  };
}

/** A tool route takes its method and path from the tool surface in schemas.ts, the same one OpenAPI is checked against. */
function tool<S extends z.ZodType>(
  operationId: ToolOperationId,
  input: S,
  run: (deps: RouterDeps, ctx: CallContext, input: z.output<S>) => Promise<OperationResult<unknown>>,
): Route {
  const { method, path } = toolOperations[operationId];
  return route({ operationId, method, path, scope: SCOPE_ACCESS, input, run });
}

const ops = toolOperations;

const ROUTES: readonly Route[] = [
  tool('getShipment', z.object({ params: ops.getShipment.params }), (deps, ctx, { params }) =>
    getShipment(deps.db, ctx, params),
  ),
  tool('listContainerEvents', z.object({ params: ops.listContainerEvents.params }), (deps, ctx, { params }) =>
    listContainerEvents(deps.db, ctx, params),
  ),
  tool('findChange', z.object({ params: ops.findChange.params }), (deps, ctx, { params }) =>
    findChange(deps.db, ctx, params),
  ),
  tool('createException', z.object({ body: ops.createException.body }), (deps, ctx, { body }) =>
    createException(deps.db, ctx, body),
  ),
  tool(
    'correctWeight',
    z.object({ params: ops.correctWeight.params, body: ops.correctWeight.body }),
    (deps, ctx, { params, body }) => correctWeight(deps.db, ctx, { ...params, ...body }),
  ),
  tool('postCharge', z.object({ body: ops.postCharge.body }), (deps, ctx, { body }) =>
    postCharge(deps.db, ctx, body),
  ),
  tool(
    'voidCharge',
    z.object({ params: ops.voidCharge.params, body: ops.voidCharge.body }),
    (deps, ctx, { params, body }) => voidCharge(deps.db, ctx, { ...params, ...body }),
  ),
  tool(
    'cancelShipment',
    z.object({ params: ops.cancelShipment.params, body: ops.cancelShipment.body }),
    (deps, ctx, { params, body }) => cancelShipment(deps.db, ctx, { ...params, ...body }),
  ),
  route({
    operationId: 'adminListChangeLog',
    method: 'GET',
    path: '/admin/change-log',
    scope: SCOPE_ADMIN,
    input: z.object({ query: ChangeLogQuerySchema }),
    run: (deps, ctx, { query }) => listChangeLog(deps.db, ctx, query),
  }),
  route({
    operationId: 'adminListFaults',
    method: 'GET',
    path: '/admin/faults',
    scope: SCOPE_ADMIN,
    input: z.object({}),
    run: (deps, ctx) => listFaults(deps.db, ctx),
  }),
  route({
    operationId: 'adminPutFault',
    method: 'PUT',
    path: '/admin/faults',
    scope: SCOPE_ADMIN,
    input: z.object({ body: PutFaultRequestSchema }),
    run: (deps, ctx, { body }) => putFault(deps.db, ctx, body),
  }),
  route({
    operationId: 'adminReset',
    method: 'POST',
    path: '/admin/reset',
    scope: SCOPE_ADMIN,
    input: z.object({}),
    run: (deps, ctx) => resetDataset(deps.db, ctx, deps.seedFor(ctx.dataset)),
  }),
];

/** Matches a path against a route template and returns its parameters, or undefined when it does not match. */
function matchPath(segments: readonly string[], path: string): Record<string, string> | undefined {
  const actual = path.split('/').slice(1);
  if (actual.length !== segments.length) return undefined;
  const params: Record<string, string> = {};
  for (const [index, segment] of segments.entries()) {
    const value = actual[index];
    if (value === undefined) return undefined;
    const name = /^\{(\w+)\}$/.exec(segment)?.[1];
    if (name === undefined) {
      if (value !== segment) return undefined;
    } else {
      try {
        params[name] = decodeURIComponent(value);
      } catch {
        // Malformed percent-encoding. Kept as it is, it fails the parameter's pattern and becomes a 400.
        params[name] = value;
      }
    }
  }
  return params;
}

function findRoute(method: string, path: string): { route: Route; params: Record<string, string> } {
  let pathMatched = false;
  for (const candidate of ROUTES) {
    const params = matchPath(candidate.segments, path);
    if (params === undefined) continue;
    if (candidate.method === method) return { route: candidate, params };
    pathMatched = true;
  }
  throw pathMatched
    ? new TmsError(405, 'METHOD_NOT_ALLOWED', 'This path does not support the method.')
    : new TmsError(404, 'ROUTE_NOT_FOUND', 'No such path.');
}

function parseBody(method: string, body: string | undefined): unknown {
  if (method === 'GET') return undefined;
  if (body === undefined || body.length === 0) return undefined;
  if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) {
    throw new TmsError(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large.');
  }
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed;
  } catch {
    throw new TmsError(400, 'INVALID_JSON', 'The request body is not valid JSON.');
  }
}

function errorBody(error: TmsError): ErrorBody {
  return {
    code: error.code,
    message: error.message,
    ...(error.extra.changeId === undefined ? {} : { changeId: error.extra.changeId }),
    ...(error.extra.issues === undefined ? {} : { issues: [...error.extra.issues] }),
  };
}

/**
 * Serves one request. The order of checks is fixed: who is calling, which route, whether the token's scope
 * allows the route, whether the input is valid, and only then the operation. Nothing is read from the
 * database before the first three have passed.
 */
export async function dispatch(deps: RouterDeps, request: HttpRequest): Promise<HttpResponse> {
  const meta: ResponseMeta = {
    route: null,
    operationId: null,
    dataset: null,
    actor: null,
    errorCode: null,
    faultFired: false,
    failure: null,
  };

  try {
    const principal: Principal = authenticate(request.claims);
    meta.actor = principal.actor;
    meta.dataset = principal.dataset;

    const { route: matched, params } = findRoute(request.method, request.path);
    meta.route = `${matched.method} ${matched.path}`;
    meta.operationId = matched.operationId;
    requireScope(principal, matched.scope);

    const ctx: CallContext = { dataset: principal.dataset, actor: principal.actor, newId: deps.newId };
    const result = await matched.handle(deps, ctx, {
      params,
      query: request.query,
      body: parseBody(request.method, request.body),
    });

    if (result.dropResponse !== undefined) {
      // The fault switch fired. The transaction is committed; the caller is told nothing it can use, in the
      // words API Gateway itself uses for a timed-out integration, so it cannot tell this from a real loss.
      meta.faultFired = true;
      if (result.dropResponse.delayMs > 0) await deps.sleep(result.dropResponse.delayMs);
      return { status: 504, body: { message: 'Endpoint request timed out' }, meta };
    }
    return { status: result.status, body: result.body, meta };
  } catch (error) {
    if (error instanceof TmsError) {
      meta.errorCode = error.code;
      return { status: error.status, body: errorBody(error), meta };
    }
    meta.errorCode = 'INTERNAL_ERROR';
    meta.failure =
      error instanceof Error
        ? // First line only: a database error's later lines can quote the row it rejected.
          { name: error.name, message: (error.message.split('\n')[0] ?? '').slice(0, 300) }
        : { name: 'NonError', message: 'A value that is not an Error was thrown' };
    const body: ErrorBody = { code: 'INTERNAL_ERROR', message: 'The request could not be completed.' };
    return { status: 500, body, meta };
  }
}

/** The routes as method and path template, for the tests that compare them with the OpenAPI document. */
export const routeTable = (): { operationId: string; method: string; path: string; scope: RouteScope }[] =>
  ROUTES.map(({ operationId, method, path, scope }) => ({ operationId, method, path, scope }));
