import type { RunId, TenantId } from '@bosun/contracts';
import type { RouteContext } from '../../http/router.ts';
import type { RunsService } from './service.ts';

export interface StreamTiming {
  /** How often the registry is read for new events. */
  readonly pollMs: number;
  /** How often a comment line keeps proxies from closing an idle stream. */
  readonly heartbeatMs: number;
  /** The stream ends after this; the client continues from `lastSeq`. */
  readonly maxMs: number;
}

export const DEFAULT_STREAM_TIMING: StreamTiming = { pollMs: 1000, heartbeatMs: 15_000, maxMs: 300_000 };

/**
 * Serves a run's events as server-sent events: each `data:` line is one `RunEventsResponse` batch, comment lines
 * are heartbeats, and the stream ends after the batch that says `complete: true`. The registry is polled: the
 * projector writes events from another task, and polling needs nothing shared between tasks.
 */
export async function streamRunEvents(
  context: RouteContext,
  runs: RunsService,
  tenantId: TenantId,
  runId: RunId,
  start: { after: number; limit: number },
  timing: StreamTiming,
): Promise<void> {
  // The first read happens before the response starts, so an unknown run still answers 404 as JSON.
  let batch = await runs.events(tenantId, runId, start.after, start.limit);
  const { reply, signal } = context;
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const begun = Date.now();
  let lastWrite = Date.now();
  let first = true;
  try {
    while (!signal.aborted) {
      if (first || batch.events.length > 0 || batch.complete) {
        raw.write(`data: ${JSON.stringify(batch)}\n\n`);
        lastWrite = Date.now();
        first = false;
      }
      if (batch.complete || Date.now() - begun >= timing.maxMs) break;
      await pause(timing.pollMs, signal);
      if (signal.aborted) break;
      if (Date.now() - lastWrite >= timing.heartbeatMs) {
        raw.write(': ping\n\n');
        lastWrite = Date.now();
      }
      batch = await runs.events(tenantId, runId, batch.lastSeq, start.limit);
    }
  } catch (error) {
    context.log.warn({ err: error, runId }, 'event stream ended by an error');
  } finally {
    raw.end();
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
