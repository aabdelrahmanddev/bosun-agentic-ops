import {
  allRoutes,
  buildPath,
  PlatformError,
  type RouteDefinition,
  RunEventsResponseSchema,
} from '@bosun/contracts';
import { z } from 'zod';
import { errorFromResponse, httpCall, parseJson } from './http.ts';
import { retryIdempotent } from './retry.ts';

/**
 * The runner's client of the platform API: the route table of `@bosun/contracts` (`allRoutes`, what the
 * control plane serves), called with a signed-in demo user's token. Every part of a request is validated
 * against the route before it leaves, and every answer against the route's response schema, so the output
 * the runner prints is the platform's own, parsed, never assumed.
 */

type Routes = typeof allRoutes;
export type ApiRoute = keyof Routes;
type Definition<Name extends ApiRoute> = Routes[Name];
type Part = 'params' | 'query' | 'body';

/** A part is required when its schema has a required field, optional when `{}` satisfies it, absent otherwise. */
type PartInput<Name extends ApiRoute, Key extends Part> =
  Definition<Name> extends Record<Key, infer Schema extends z.ZodType>
    ? Record<never, never> extends z.input<Schema>
      ? { [K in Key]?: z.input<Schema> }
      : { [K in Key]: z.input<Schema> }
    : { [K in Key]?: never };

export type ApiInput<Name extends ApiRoute> = PartInput<Name, 'params'> &
  PartInput<Name, 'query'> &
  PartInput<Name, 'body'>;

export type ApiResponse<Name extends ApiRoute> = z.infer<Definition<Name>['response']>;
export type RunEventsBatch = z.infer<typeof RunEventsResponseSchema>;

interface Parser<Output> {
  parse(value: unknown): Output;
}

/** The response schema of each route, typed by what it yields, so a generic call needs no cast. */
type ResponseTable<Names extends ApiRoute = ApiRoute> = {
  [Name in Names]: { response: Parser<ApiResponse<Name>> };
};
const RESPONSES: ResponseTable = allRoutes;

function parseResponse<Name extends ApiRoute>(name: Name, body: unknown): ApiResponse<Name> {
  const table: ResponseTable<Name> = RESPONSES;
  return table[name].response.parse(body);
}

export interface CallOptions {
  /** Default 30 s. Model-backed routes (drafts, proposals) pass more. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Retry on transient failures. Defaults to true for GET only; set for a write that is idempotent by design. */
  readonly idempotent?: boolean;
}

/** The server answered, but not with an event stream: the caller polls instead. */
export class StreamUnavailableError extends Error {
  constructor(status: number) {
    super(`The server did not answer with an event stream (status ${status}).`);
    this.name = 'StreamUnavailableError';
  }
}

/** The stream sent nothing, not even a heartbeat, for too long: the connection is treated as broken. */
export class StreamIdleError extends Error {
  constructor(idleMs: number) {
    super(`The event stream sent nothing for ${Math.round(idleMs / 1000)} s.`);
    this.name = 'StreamIdleError';
  }
}

/** The server did not send the stream's response headers in time. */
export class StreamConnectTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`The event stream did not answer within ${Math.round(timeoutMs / 1000)} s.`);
    this.name = 'StreamConnectTimeoutError';
  }
}

/** Splits a server-sent event stream into the `data` payloads of its events; comment lines are heartbeats. */
export function createSseParser(onData: (data: string) => void): (chunk: string) => void {
  let buffer = '';
  return (chunk) => {
    buffer += chunk.replaceAll('\r\n', '\n');
    let end = buffer.indexOf('\n\n');
    while (end >= 0) {
      const data = buffer
        .slice(0, end)
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      buffer = buffer.slice(end + 2);
      if (data !== '') onData(data);
      end = buffer.indexOf('\n\n');
    }
  };
}

const ParamsSchema = z.record(z.string(), z.union([z.string(), z.number()]));
const QuerySchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]).optional());

interface LooseInput {
  readonly params?: unknown;
  readonly query?: unknown;
  readonly body?: unknown;
}

interface BuiltRequest {
  readonly method: RouteDefinition['method'];
  readonly path: string;
  readonly search: string;
  readonly body: unknown;
}

function buildRequest(name: ApiRoute, input: LooseInput): BuiltRequest {
  const definition: RouteDefinition = allRoutes[name];
  try {
    const params = ParamsSchema.parse(definition.params?.parse(input.params ?? {}) ?? {});
    const parsedQuery = QuerySchema.parse(definition.query?.parse(input.query ?? {}) ?? {});
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(parsedQuery)) {
      if (value !== undefined) query.set(key, String(value));
    }
    const body: unknown = definition.body?.parse(input.body ?? {});
    const search = query.toString();
    return {
      method: definition.method,
      path: buildPath(definition.path, params),
      search: search === '' ? '' : `?${search}`,
      body,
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

export interface PlatformClientOptions {
  /** The platform's origin (the web app's CloudFront address), without a trailing slash. */
  readonly baseUrl: string;
  /** A valid access token of the user this client acts for (what the control plane verifies). Asked for on every attempt. */
  readonly token: () => Promise<string>;
  readonly fetch?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 30_000;
/** The server sends a heartbeat every few seconds; this much silence means the connection is gone. */
const STREAM_IDLE_MS = 90_000;

export class PlatformClient {
  private readonly options: PlatformClientOptions;

  constructor(options: PlatformClientOptions) {
    this.options = options;
  }

  async call<Name extends ApiRoute>(
    name: Name,
    input: ApiInput<Name>,
    options: CallOptions = {},
  ): Promise<ApiResponse<Name>> {
    const request = buildRequest(name, input);
    const once = async (_attempt: number, signal: AbortSignal | undefined) => {
      const token = await this.options.token();
      const response = await httpCall(
        {
          url: `${this.options.baseUrl}${request.path}${request.search}`,
          method: request.method,
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${token}`,
            ...(request.body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
          timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          signal,
        },
        this.options.fetch,
      );
      const body = parseJson(response.text);
      if (response.status < 200 || response.status >= 300) throw errorFromResponse(response.status, body);
      try {
        return parseResponse(name, body);
      } catch (error) {
        throw new PlatformError(
          'internal',
          `The answer to ${name} was not in the form the contract states.`,
          {
            cause: error,
          },
        );
      }
    };
    const idempotent = options.idempotent ?? request.method === 'GET';
    return idempotent
      ? retryIdempotent(once, options.signal === undefined ? {} : { signal: options.signal })
      : once(1, options.signal);
  }

  /**
   * Follows a run's events as a server-sent event stream from sequence `after`, calling `onBatch` for each
   * batch, until the server closes the stream. Throws `StreamUnavailableError` when the server offers no
   * stream, a `PlatformError` when it refuses, `StreamConnectTimeoutError` when the response headers do not
   * come within 30 s and `StreamIdleError` when the open stream sends nothing, not even a heartbeat, for 90 s.
   * Nothing bounds how long a stream that keeps talking stays open: a run takes minutes.
   */
  async streamRunEvents(
    runId: string,
    after: number,
    onBatch: (batch: RunEventsBatch) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const request = buildRequest('listRunEvents', { params: { runId }, query: { after } });
    // The signal given to fetch also governs the body, so each time-out is a controller whose timer can be
    // stopped. A deadline signal there (AbortSignal.timeout) would cut the stream off mid-run when it fired.
    const connect = new AbortController();
    const idle = new AbortController();
    const connectTimer = setTimeout(() => connect.abort(), DEFAULT_TIMEOUT_MS);
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const touch = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => idle.abort(), STREAM_IDLE_MS);
    };
    try {
      const token = await this.options.token();
      const doFetch = this.options.fetch ?? fetch;
      const response = await doFetch(`${this.options.baseUrl}${request.path}${request.search}`, {
        method: 'GET',
        headers: { accept: 'text/event-stream', authorization: `Bearer ${token}` },
        signal: AbortSignal.any([signal, connect.signal, idle.signal]),
      });
      // The headers are in: from here on only silence ends the stream.
      clearTimeout(connectTimer);
      touch();
      const type = (response.headers.get('content-type') ?? '').toLowerCase();
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        throw errorFromResponse(response.status, parseJson(await response.text()));
      }
      if (!response.ok || response.body === null || !type.startsWith('text/event-stream')) {
        await response.body?.cancel();
        throw new StreamUnavailableError(response.status);
      }
      const parse = createSseParser((data) => onBatch(RunEventsResponseSchema.parse(JSON.parse(data))));
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        touch();
        parse(chunk.value);
      }
    } catch (error) {
      if (!signal.aborted && connect.signal.aborted) throw new StreamConnectTimeoutError(DEFAULT_TIMEOUT_MS);
      if (!signal.aborted && idle.signal.aborted) throw new StreamIdleError(STREAM_IDLE_MS);
      throw error;
    } finally {
      clearTimeout(connectTimer);
      clearTimeout(idleTimer);
    }
  }

  /** One batch of a run's events after `after`, as JSON. */
  listRunEvents(runId: string, after: number, signal?: AbortSignal): Promise<RunEventsBatch> {
    return this.call(
      'listRunEvents',
      { params: { runId }, query: { after, limit: 500 } },
      signal === undefined ? {} : { signal },
    );
  }
}
