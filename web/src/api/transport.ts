import { type AnyRouteName, type HttpMethod, PlatformError } from '@bosun/contracts';

/** One call of the API, after the client has validated and placed its parts. */
export interface TransportRequest {
  route: AnyRouteName;
  method: HttpMethod;
  /** The path with its parameters filled in: `/api/runs/run_01…/events`. */
  path: string;
  /** The parsed path parameters, for a transport that does not want to take the path apart again. */
  params: Readonly<Record<string, string | number>>;
  query: Readonly<Record<string, string>>;
  /** The parsed body. `undefined` for a GET. */
  body: unknown;
  signal: AbortSignal;
}

export interface TransportResponse {
  status: number;
  /** The decoded JSON body, or `undefined` when the answer was not JSON. */
  body: unknown;
}

/**
 * Where calls go. Production uses `fetchTransport`; the fixture preview supplies its own (web/preview), which
 * is why the client never touches `fetch` itself.
 */
export interface Transport {
  request(request: TransportRequest): Promise<TransportResponse>;
  /**
   * The same GET as a server-sent event stream: `onMessage` receives the decoded `data` of each event until
   * the server closes the stream. Throws `StreamUnavailableError` when the server does not offer a stream.
   */
  stream?(request: TransportRequest, onMessage: (data: unknown) => void): Promise<void>;
}

/** The server answered, but not with an event stream. The caller falls back to polling. */
export class StreamUnavailableError extends Error {
  constructor() {
    super('The server did not answer with an event stream.');
    this.name = 'StreamUnavailableError';
  }
}

export interface FetchTransportOptions {
  /** Origin and optional prefix of the API, without a trailing slash. */
  baseUrl: string;
  /** The bearer token of the signed-in user, refreshed by the caller if needed. */
  getAccessToken: () => Promise<string | undefined>;
  fetch?: typeof fetch;
}

const JSON_TYPE = 'application/json';
const EVENT_STREAM_TYPE = 'text/event-stream';

/**
 * Whether an error is the rejection of an aborted call. Decided by name: an `AbortError` raised in another
 * realm (an iframe, a test environment) is not an instance of this realm's `Error`.
 */
export function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError';
}

function isType(response: Response, type: string): boolean {
  return (response.headers.get('content-type') ?? '').toLowerCase().startsWith(type);
}

/** Splits a server-sent event stream into the `data` payloads of its events. */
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
      if (data !== '') {
        onData(data);
      }
      end = buffer.indexOf('\n\n');
    }
  };
}

export function fetchTransport(options: FetchTransportOptions): Transport {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);

  const send = async (request: TransportRequest, accept: string): Promise<Response> => {
    const token = await options.getAccessToken();
    const search = new URLSearchParams(request.query).toString();
    const headers: Record<string, string> = { accept };
    if (token !== undefined) {
      headers.authorization = `Bearer ${token}`;
    }
    if (request.body !== undefined) {
      headers['content-type'] = JSON_TYPE;
    }
    try {
      return await doFetch(`${options.baseUrl}${request.path}${search === '' ? '' : `?${search}`}`, {
        method: request.method,
        headers,
        signal: request.signal,
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      });
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }
      throw new PlatformError('upstream_timeout', 'The server could not be reached.', { cause: error });
    }
  };

  return {
    async request(request) {
      const response = await send(request, JSON_TYPE);
      const body: unknown = isType(response, JSON_TYPE) ? await response.json() : undefined;
      return { status: response.status, body };
    },

    async stream(request, onMessage) {
      const response = await send(request, EVENT_STREAM_TYPE);
      if (!response.ok || response.body === null || !isType(response, EVENT_STREAM_TYPE)) {
        await response.body?.cancel();
        throw new StreamUnavailableError();
      }
      const parse = createSseParser((data) => onMessage(JSON.parse(data)));
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        parse(chunk.value);
      }
    },
  };
}
