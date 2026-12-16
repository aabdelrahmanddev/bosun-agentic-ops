import { ErrorBodySchema, type ErrorCode, PlatformError } from '@bosun/contracts';

/**
 * One HTTP call with a deadline. Every request the runner makes outside the AWS SDK goes through here, so
 * none can hang a live demo: the call is aborted when its time is up or when the caller aborts.
 */

export interface HttpRequest {
  readonly url: string;
  readonly method: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

/** The caller's signal and a deadline, as one signal. */
export function deadlineSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

export async function httpCall(request: HttpRequest, fetchImpl: typeof fetch = fetch): Promise<HttpResponse> {
  const response = await fetchImpl(request.url, {
    method: request.method,
    ...(request.headers === undefined ? {} : { headers: { ...request.headers } }),
    ...(request.body === undefined ? {} : { body: request.body }),
    signal: deadlineSignal(request.timeoutMs, request.signal),
  });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

/** The JSON value of a body, or `undefined` when it is empty or not JSON. */
export function parseJson(text: string): unknown {
  if (text.trim() === '') return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return undefined;
  }
}

/** Codes for answers without an error body of the platform (a proxy's page, an empty 502). */
const STATUS_CODES: Readonly<Record<number, ErrorCode>> = {
  400: 'validation',
  401: 'unauthenticated',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  422: 'compile_error',
  429: 'rate_limited',
  502: 'upstream_timeout',
  503: 'upstream_timeout',
  504: 'upstream_timeout',
};

/** The platform's own error, or one derived from the status. */
export function errorFromResponse(status: number, body: unknown): PlatformError {
  const parsed = ErrorBodySchema.safeParse(body);
  if (parsed.success) return PlatformError.fromBody(parsed.data);
  return new PlatformError(STATUS_CODES[status] ?? 'internal', `The server answered with status ${status}.`);
}
