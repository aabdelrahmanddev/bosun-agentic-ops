import { PlatformError, type RunEvent } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import { EventLog, followRunEvents, type RunEventSource } from '../src/lib/events.ts';
import {
  createSseParser,
  PlatformClient,
  type RunEventsBatch,
  StreamUnavailableError,
} from '../src/lib/platform.ts';
import { batch, RUN_ID, runCompleted, stepStarted } from './support.ts';

const noSleep = async () => {};

function seqs(events: readonly RunEvent[]): number[] {
  return events.map((event) => event.seq);
}

describe('EventLog', () => {
  it('delivers a batch in sequence order, whatever order it arrived in', () => {
    const delivered: number[] = [];
    const log = new EventLog((event) => delivered.push(event.seq));
    log.take(batch([stepStarted(2), stepStarted(0), stepStarted(1)]));
    expect(delivered).toEqual([0, 1, 2]);
    expect(log.after).toBe(2);
  });

  it('delivers each sequence number once across overlapping batches', () => {
    const delivered: number[] = [];
    const log = new EventLog((event) => delivered.push(event.seq));
    log.take(batch([stepStarted(0), stepStarted(1)]));
    log.take(batch([stepStarted(1), stepStarted(2)]));
    log.take(batch([stepStarted(2)]));
    expect(delivered).toEqual([0, 1, 2]);
    expect(seqs(log.events)).toEqual([0, 1, 2]);
  });

  it('resumes after the server’s lastSeq even when it skipped numbers', () => {
    const log = new EventLog(() => {});
    log.take({ events: [stepStarted(0)], lastSeq: 7, complete: false });
    expect(log.after).toBe(7);
  });

  it('is complete once a batch says so', () => {
    const log = new EventLog(() => {});
    log.take(batch([runCompleted(3)], true));
    expect(log.complete).toBe(true);
  });
});

/** A source whose stream calls play the scripted answers in turn; `poll` answers from its own list. */
function scriptedSource(
  streams: readonly ((after: number, onBatch: (b: RunEventsBatch) => void) => Promise<void>)[],
  polls: readonly RunEventsBatch[] = [],
) {
  const streamCalls: number[] = [];
  const pollCalls: number[] = [];
  const source: RunEventSource = {
    async stream(after, onBatch) {
      streamCalls.push(after);
      const play = streams[streamCalls.length - 1];
      if (play === undefined) throw new TypeError('fetch failed');
      await play(after, onBatch);
    },
    async poll(after) {
      pollCalls.push(after);
      const answer = polls[pollCalls.length - 1];
      if (answer === undefined) throw new PlatformError('upstream_timeout', 'no more answers');
      return answer;
    },
  };
  return { source, streamCalls, pollCalls };
}

describe('followRunEvents', () => {
  it('reconnects from the last sequence number when the server ends the stream before the run is done', async () => {
    const { source, streamCalls } = scriptedSource([
      async (_after, onBatch) => {
        onBatch(batch([stepStarted(0), stepStarted(1), stepStarted(2)]));
      },
      async (_after, onBatch) => {
        // The server repeats seq 2 after the reconnect; it is delivered once.
        onBatch(batch([stepStarted(2), stepStarted(3), runCompleted(4)], true));
      },
    ]);
    const delivered: number[] = [];
    const result = await followRunEvents(source, (event) => delivered.push(event.seq), {
      signal: new AbortController().signal,
      deadlineMs: 60_000,
      sleep: noSleep,
    });
    expect(streamCalls).toEqual([-1, 2]);
    expect(delivered).toEqual([0, 1, 2, 3, 4]);
    expect(result.complete).toBe(true);
    expect(result.reconnects).toBe(1);
  });

  it('reconnects after a broken connection without losing or repeating events', async () => {
    const { source, streamCalls } = scriptedSource([
      async (_after, onBatch) => {
        onBatch(batch([stepStarted(0), stepStarted(1)]));
        throw new TypeError('terminated');
      },
      async (_after, onBatch) => {
        onBatch(batch([stepStarted(1), runCompleted(2)], true));
      },
    ]);
    const delivered: number[] = [];
    await followRunEvents(source, (event) => delivered.push(event.seq), {
      signal: new AbortController().signal,
      deadlineMs: 60_000,
      sleep: noSleep,
    });
    expect(streamCalls).toEqual([-1, 1]);
    expect(delivered).toEqual([0, 1, 2]);
  });

  it('polls when the server offers no stream', async () => {
    const modes: string[] = [];
    const { source, pollCalls } = scriptedSource(
      [
        async () => {
          throw new StreamUnavailableError(200);
        },
      ],
      [batch([stepStarted(0)]), batch([]), batch([stepStarted(1), runCompleted(2)], true)],
    );
    const result = await followRunEvents(source, () => {}, {
      signal: new AbortController().signal,
      deadlineMs: 60_000,
      sleep: noSleep,
      onMode: (mode) => modes.push(mode),
    });
    expect(modes).toEqual(['stream', 'poll']);
    expect(pollCalls).toEqual([-1, 0, 0]);
    expect(seqs(result.events)).toEqual([0, 1, 2]);
  });

  it('switches to polling after repeated stream failures that bring nothing', async () => {
    const failing = async () => {
      throw new TypeError('fetch failed');
    };
    const { source, streamCalls } = scriptedSource(
      [failing, failing, failing],
      [batch([runCompleted(0)], true)],
    );
    const result = await followRunEvents(source, () => {}, {
      signal: new AbortController().signal,
      deadlineMs: 60_000,
      sleep: noSleep,
      maxStreamFailures: 3,
    });
    expect(streamCalls).toHaveLength(3);
    expect(result.complete).toBe(true);
  });

  it('keeps polling through transient errors', async () => {
    let calls = 0;
    const source: RunEventSource = {
      stream: async () => {
        throw new StreamUnavailableError(406);
      },
      poll: async () => {
        calls += 1;
        if (calls === 1) throw new PlatformError('upstream_timeout', 'busy');
        return batch([runCompleted(0)], true);
      },
    };
    const result = await followRunEvents(source, () => {}, {
      signal: new AbortController().signal,
      deadlineMs: 60_000,
      sleep: noSleep,
    });
    expect(calls).toBe(2);
    expect(result.complete).toBe(true);
  });

  it('stops at once on an answer no retry can change', async () => {
    const source: RunEventSource = {
      stream: async () => {
        throw new PlatformError('not_found', 'no such run');
      },
      poll: async () => batch([]),
    };
    await expect(
      followRunEvents(source, () => {}, {
        signal: new AbortController().signal,
        deadlineMs: 60_000,
        sleep: noSleep,
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('gives up at the deadline', async () => {
    let clock = 0;
    const source: RunEventSource = {
      stream: async () => {
        throw new StreamUnavailableError(200);
      },
      poll: async () => batch([]),
    };
    await expect(
      followRunEvents(source, () => {}, {
        signal: new AbortController().signal,
        deadlineMs: 10_000,
        sleep: async (milliseconds) => {
          clock += milliseconds;
        },
        now: () => clock,
        pollMs: 3_000,
      }),
    ).rejects.toMatchObject({ code: 'deadline_exceeded' });
  });
});

describe('server-sent events', () => {
  it('splits data payloads across chunk boundaries and ignores heartbeats', () => {
    const payloads: string[] = [];
    const feed = createSseParser((data) => payloads.push(data));
    feed(': ping\n\nda');
    feed('ta: {"a":1}\n');
    feed('\ndata: {"b":2}\r\n\r\n: ping\n\n');
    expect(payloads).toEqual(['{"a":1}', '{"b":2}']);
  });

  function sseResponse(text: string, status = 200, type = 'text/event-stream'): Response {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
    return new Response(stream, { status, headers: { 'content-type': type } });
  }

  function client(answer: () => Response, seen: string[] = []): PlatformClient {
    return new PlatformClient({
      baseUrl: 'https://platform.example',
      token: async () => 'token',
      fetch: async (input) => {
        seen.push(String(input));
        return answer();
      },
    });
  }

  it('streams the batches of a run from the sequence asked for', async () => {
    const body = `data: ${JSON.stringify(batch([stepStarted(3)]))}\n\n: ping\n\ndata: ${JSON.stringify(batch([runCompleted(4)], true))}\n\n`;
    const seen: string[] = [];
    const batches: RunEventsBatch[] = [];
    await client(() => sseResponse(body), seen).streamRunEvents(
      RUN_ID,
      2,
      (received) => batches.push(received),
      new AbortController().signal,
    );
    expect(seen[0]).toBe(`https://platform.example/api/runs/${RUN_ID}/events?after=2&limit=200`);
    expect(batches.map((received) => seqs(received.events))).toEqual([[3], [4]]);
    expect(batches[1]?.complete).toBe(true);
  });

  it('reports a JSON answer as no stream, so the caller polls', async () => {
    await expect(
      client(() => sseResponse('{}', 200, 'application/json')).streamRunEvents(
        RUN_ID,
        -1,
        () => {},
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(StreamUnavailableError);
  });

  it('reports a refusal as the platform’s error', async () => {
    const refusal = () =>
      new Response(JSON.stringify({ error: { code: 'not_found', message: 'no such run' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    await expect(
      client(refusal).streamRunEvents(RUN_ID, -1, () => {}, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});
