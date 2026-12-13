import {
  buildPath,
  ErrorBodySchema,
  type ErrorCode,
  PlatformError,
  type RouteDefinition,
  type RouteName,
  type RouteResponse,
  RunEventsResponseSchema,
  routes,
} from '@bosun/contracts';
import { z } from 'zod';
import { isAbortError, StreamUnavailableError, type Transport, type TransportRequest } from './transport.ts';

type Definition<Name extends RouteName> = (typeof routes)[Name];
type Part = 'params' | 'query' | 'body';

/** A part is required when its schema has a required field, optional when `{}` satisfies it, absent otherwise. */
type PartInput<Name extends RouteName, Key extends Part> =
  Definition<Name> extends Record<Key, infer Schema extends z.ZodType>
    ? Record<never, never> extends z.input<Schema>
      ? { [K in Key]?: z.input<Schema> }
      : { [K in Key]: z.input<Schema> }
    : { [K in Key]?: never };

/** What a caller passes for a route: its path parameters, query and body, as the route table declares them. */
export type CallInput<Name extends RouteName> = PartInput<Name, 'params'> &
  PartInput<Name, 'query'> &
  PartInput<Name, 'body'>;

export interface CallOptions {
  /** Cancels the call. The promise then rejects with the signal's `AbortError`. */
  signal?: AbortSignal | undefined;
  /** How long to wait for an answer. Default 20 seconds. */
  timeoutMs?: number;
}

type CallArgs<Name extends RouteName> =
  Record<never, never> extends CallInput<Name>
    ? [input?: CallInput<Name>, options?: CallOptions]
    : [input: CallInput<Name>, options?: CallOptions];

export type RunEventsBatch = RouteResponse<'listRunEvents'>;

export interface ApiClient {
  /** Calls one route of the table. Every part is validated on the way out, and the response on the way in. */
  call<Name extends RouteName>(name: Name, ...args: CallArgs<Name>): Promise<RouteResponse<Name>>;
  /**
   * Follows a run's events as a server-sent event stream, starting after sequence number `after`. Resolves
   * when the server closes the stream. Rejects with `StreamUnavailableError` when there is no stream to
   * follow, so the caller can poll instead.
   */
  streamRunEvents(
    runId: string,
    after: number,
    onBatch: (batch: RunEventsBatch) => void,
    signal: AbortSignal,
  ): Promise<void>;
}

export interface ApiClientHooks {
  /** The server refused the token. The app shows the sign-in screen. */
  onUnauthenticated?: () => void;
}

export const DEFAULT_TIMEOUT_MS = 20_000;

/** Codes for answers that carry no error body (a proxy's page, an empty 502). */
const STATUS_CODES: Readonly<Record<number, ErrorCode>> = {
  400: 'validation',
  401: 'unauthenticated',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  422: 'compile_error',
  429: 'rate_limited',
  504: 'upstream_timeout',
};

/** The error of a response that is not a success: the server's own, or one derived from the status. */
export function errorFromResponse(status: number, body: unknown): PlatformError {
  const parsed = ErrorBodySchema.safeParse(body);
  if (parsed.success) {
    return PlatformError.fromBody(parsed.data);
  }
  return new PlatformError(STATUS_CODES[status] ?? 'internal', `The server answered with status ${status}.`);
}

interface Parser<Output> {
  parse(value: unknown): Output;
}

/**
 * The response schema of each route, typed by what it yields. The route table is checked against this type
 * once, route by route; a generic call can then read "the parser of route N" without a cast.
 */
type ResponseTable<Names extends RouteName = RouteName> = {
  [Name in Names]: { response: Parser<RouteResponse<Name>> };
};
const RESPONSES: ResponseTable = routes;

function parseResponse<Name extends RouteName>(name: Name, body: unknown): RouteResponse<Name> {
  const table: ResponseTable<Name> = RESPONSES;
  return table[name].response.parse(body);
}

const ParamsSchema = z.record(z.string(), z.union([z.string(), z.number()]));
const QuerySchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]).optional());

interface LooseInput {
  params?: unknown;
  query?: unknown;
  body?: unknown;
}

/** Validates what the caller passed against the route and places it. A mistake here is the app's, not the user's. */
function buildRequest(name: RouteName, input: LooseInput, signal: AbortSignal): TransportRequest {
  const definition: RouteDefinition = routes[name];
  try {
    const params = ParamsSchema.parse(definition.params?.parse(input.params ?? {}) ?? {});
    const parsedQuery = QuerySchema.parse(definition.query?.parse(input.query ?? {}) ?? {});
    const query = Object.fromEntries(
      Object.entries(parsedQuery).flatMap(([key, value]) =>
        value === undefined ? [] : [[key, String(value)]],
      ),
    );
    const body: unknown = definition.body?.parse(input.body ?? {});
    return {
      route: name,
      method: definition.method,
      path: buildPath(definition.path, params),
      params,
      query,
      body,
      signal,
    };
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new PlatformError(
        'validation',
        `The request for ${name} is not valid: ${z.prettifyError(error)}`,
        {
          cause: error,
        },
      );
    }
    throw error;
  }
}

export function createApiClient(transport: Transport, hooks: ApiClientHooks = {}): ApiClient {
  /** Runs `work` under a signal that fires when the caller aborts or the time runs out. */
  const withDeadline = async <Result>(
    options: CallOptions,
    work: (signal: AbortSignal) => Promise<Result>,
  ): Promise<Result> => {
    const controller = new AbortController();
    const outer = options.signal;
    const abortFromOuter = () => controller.abort(outer?.reason);
    if (outer?.aborted === true) {
      abortFromOuter();
    }
    outer?.addEventListener('abort', abortFromOuter, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      return await work(controller.signal);
    } catch (error) {
      if (timedOut && isAbortError(error)) {
        throw new PlatformError('upstream_timeout', 'The server did not answer in time.', { cause: error });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', abortFromOuter);
    }
  };

  const fail = (error: PlatformError): never => {
    if (error.code === 'unauthenticated') {
      hooks.onUnauthenticated?.();
    }
    throw error;
  };

  return {
    async call<Name extends RouteName>(name: Name, ...args: CallArgs<Name>) {
      const [input, options] = args;
      const response = await withDeadline(options ?? {}, (signal) =>
        transport.request(buildRequest(name, input ?? {}, signal)),
      );
      if (response.status < 200 || response.status >= 300) {
        return fail(errorFromResponse(response.status, response.body));
      }
      try {
        return parseResponse(name, response.body);
      } catch (error) {
        throw new PlatformError('internal', `The server's answer to ${name} was not in the expected form.`, {
          cause: error,
        });
      }
    },

    async streamRunEvents(runId, after, onBatch, signal) {
      if (transport.stream === undefined) {
        throw new StreamUnavailableError();
      }
      const request = buildRequest('listRunEvents', { params: { runId }, query: { after } }, signal);
      await transport.stream(request, (data) => onBatch(RunEventsResponseSchema.parse(data)));
    },
  };
}
