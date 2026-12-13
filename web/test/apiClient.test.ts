import { isPlatformError, type PlatformError } from '@bosun/contracts';
import { describe, expect, it, vi } from 'vitest';
import { createFixtureTransport } from '../preview/fixtureTransport.ts';
import { createApiClient } from '../src/api/client.ts';
import {
  createSseParser,
  fetchTransport,
  StreamUnavailableError,
  type Transport,
  type TransportRequest,
} from '../src/api/transport.ts';

const RUN_ID = 'run_01JF4ZK8Q2N7M3X5V9B6C0D1EH';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A real `me` answer, taken from the fixtures so that it is valid by construction. */
async function meBody(): Promise<unknown> {
  const fixture = createFixtureTransport({ latencyMs: 0 });
  return createApiClient(fixture).call('me');
}

async function failure(work: Promise<unknown>): Promise<PlatformError> {
  const error: unknown = await work.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!isPlatformError(error)) {
    throw new Error(`Expected a PlatformError, got ${String(error)}`);
  }
  return error;
}

describe('the API client', () => {
  it('builds the path, the query and the body from the route table and parses the answer', async () => {
    const seen: TransportRequest[] = [];
    const transport: Transport = {
      request: (request) => {
        seen.push(request);
        return Promise.resolve({ status: 200, body: { events: [], lastSeq: 4, complete: false } });
      },
    };
    const batch = await createApiClient(transport).call('listRunEvents', {
      params: { runId: RUN_ID },
      query: { after: 4 },
    });
    expect(batch).toEqual({ events: [], lastSeq: 4, complete: false });
    expect(seen[0]).toMatchObject({
      route: 'listRunEvents',
      method: 'GET',
      path: `/api/runs/${RUN_ID}/events`,
      query: { after: '4', limit: '200' },
      body: undefined,
    });
  });

  it('refuses a request that does not fit the route before anything is sent', async () => {
    const request = vi.fn<Transport['request']>();
    const error = await failure(
      createApiClient({ request }).call('listRunEvents', { params: { runId: 'not-a-run-id' }, query: {} }),
    );
    expect(error.code).toBe('validation');
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses an answer that is not in the shape of the contract', async () => {
    const transport: Transport = {
      request: () => Promise.resolve({ status: 200, body: { events: 'none' } }),
    };
    const error = await failure(
      createApiClient(transport).call('listRunEvents', { params: { runId: RUN_ID }, query: {} }),
    );
    expect(error.code).toBe('internal');
  });

  it('turns an error body into the PlatformError it describes', async () => {
    const transport: Transport = {
      request: () =>
        Promise.resolve({
          status: 409,
          body: { error: { code: 'conflict', message: 'Already decided.', details: { state: 'approved' } } },
        }),
    };
    const error = await failure(createApiClient(transport).call('me'));
    expect(error.code).toBe('conflict');
    expect(error.message).toBe('Already decided.');
    expect(error.details).toEqual({ state: 'approved' });
  });

  it('maps an error without a body by its status', async () => {
    const answer = (status: number) =>
      failure(createApiClient({ request: () => Promise.resolve({ status, body: undefined }) }).call('me'));
    expect((await answer(401)).code).toBe('unauthenticated');
    expect((await answer(403)).code).toBe('forbidden');
    expect((await answer(404)).code).toBe('not_found');
    expect((await answer(502)).code).toBe('internal');
  });

  it('reports a lost session once, so the app can show the sign-in screen', async () => {
    const onUnauthenticated = vi.fn();
    const transport: Transport = { request: () => Promise.resolve({ status: 401, body: undefined }) };
    await failure(createApiClient(transport, { onUnauthenticated }).call('me'));
    expect(onUnauthenticated).toHaveBeenCalledTimes(1);
  });

  it('aborts the transport when the caller aborts', async () => {
    const controller = new AbortController();
    let signal: AbortSignal | undefined;
    const transport: Transport = {
      request: (request) => {
        signal = request.signal;
        return new Promise((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      },
    };
    const call = createApiClient(transport).call('me', {}, { signal: controller.signal });
    controller.abort();
    await expect(call).rejects.toMatchObject({ name: 'AbortError' });
    expect(signal?.aborted).toBe(true);
  });

  it('gives up after the timeout and says so', async () => {
    const transport: Transport = {
      request: (request) =>
        new Promise((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    };
    const error = await failure(createApiClient(transport).call('me', {}, { timeoutMs: 10 }));
    expect(error.code).toBe('upstream_timeout');
  });
});

describe('the fetch transport', () => {
  it('sends the bearer token, the query and a JSON body to the configured API', async () => {
    const body = await meBody();
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(json({ run: 'ignored' })));
    const transport = fetchTransport({
      baseUrl: 'https://api.example.test',
      getAccessToken: () => Promise.resolve('token-1'),
      fetch: fetchMock,
    });
    await createApiClient(transport)
      .call('cancelRun', { params: { runId: RUN_ID }, body: { reason: 'Wrong shipment' } })
      .catch(() => undefined);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`https://api.example.test/api/runs/${RUN_ID}/cancel`);
    expect(init?.method).toBe('POST');
    expect(init?.headers).toMatchObject({
      authorization: 'Bearer token-1',
      'content-type': 'application/json',
    });
    expect(init?.body).toBe(JSON.stringify({ reason: 'Wrong shipment' }));

    fetchMock.mockImplementation(() => Promise.resolve(json(body)));
    const me = await createApiClient(transport).call('me');
    expect(me.tenant.name).toBe('Hanse Freight');
  });

  it('says the server could not be reached when the network fails', async () => {
    const transport = fetchTransport({
      baseUrl: 'https://api.example.test',
      getAccessToken: () => Promise.resolve(undefined),
      fetch: () => Promise.reject(new TypeError('Failed to fetch')),
    });
    const error = await failure(createApiClient(transport).call('me'));
    expect(error.code).toBe('upstream_timeout');
  });

  it('reads a server-sent event stream batch by batch', async () => {
    const encoder = new TextEncoder();
    const first = { events: [], lastSeq: 1, complete: false };
    const second = { events: [], lastSeq: 2, complete: true };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // A batch split across two chunks, then a comment line and a second batch.
        const text = `data: ${JSON.stringify(first)}\n\n: keep-alive\n\ndata: ${JSON.stringify(second)}\n\n`;
        controller.enqueue(encoder.encode(text.slice(0, 20)));
        controller.enqueue(encoder.encode(text.slice(20)));
        controller.close();
      },
    });
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(stream, { headers: { 'content-type': 'text/event-stream' } })),
    );
    const transport = fetchTransport({
      baseUrl: '',
      getAccessToken: () => Promise.resolve('token-1'),
      fetch: fetchMock,
    });
    const batches: unknown[] = [];
    await createApiClient(transport).streamRunEvents(
      RUN_ID,
      -1,
      (batch) => batches.push(batch),
      new AbortController().signal,
    );
    expect(batches).toEqual([first, second]);
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
      accept: 'text/event-stream',
      authorization: 'Bearer token-1',
    });
  });

  it('reports that there is no stream when the server answers with JSON', async () => {
    const transport = fetchTransport({
      baseUrl: '',
      getAccessToken: () => Promise.resolve(undefined),
      fetch: () => Promise.resolve(json({ events: [], lastSeq: -1, complete: false })),
    });
    await expect(
      createApiClient(transport).streamRunEvents(RUN_ID, -1, () => undefined, new AbortController().signal),
    ).rejects.toBeInstanceOf(StreamUnavailableError);
  });

  it('joins the data lines of one event and ignores the rest', () => {
    const seen: string[] = [];
    const parse = createSseParser((data) => seen.push(data));
    parse('event: batch\r\ndata: {"a":\r\ndata: 1}\r\n\r\nid: 7\n\n');
    expect(seen).toEqual(['{"a":\n1}']);
  });
});
