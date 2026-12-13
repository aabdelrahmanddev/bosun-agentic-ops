import { isPlatformError, PlatformError, type RunEvent } from '@bosun/contracts';
import type { RunEventsBatch } from './platform.ts';
import { StreamUnavailableError } from './platform.ts';
import { sleep as realSleep } from './retry.ts';

/**
 * Follows a run's events the way the web timeline does: a server-sent event stream first, reconnecting from
 * the last sequence number when the server closes it or the connection breaks, and polling "events after n"
 * when the server offers no stream. Each event is delivered once, in sequence order, whatever the transport
 * repeats.
 */

export interface RunEventSource {
  /** Streams batches after `after` until the server closes the stream. */
  stream(after: number, onBatch: (batch: RunEventsBatch) => void, signal: AbortSignal): Promise<void>;
  /** One batch after `after`. */
  poll(after: number, signal: AbortSignal): Promise<RunEventsBatch>;
}

export type FollowMode = 'stream' | 'poll';

export interface FollowOptions {
  readonly signal: AbortSignal;
  /** Give up after this long. */
  readonly deadlineMs: number;
  readonly pollMs?: number;
  /** Consecutive stream failures before switching to polling for good. */
  readonly maxStreamFailures?: number;
  readonly reconnectDelayMs?: number;
  readonly sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  readonly now?: () => number;
  readonly onMode?: (mode: FollowMode, reason: string) => void;
}

export interface FollowResult {
  /** Every event delivered, in sequence order. */
  readonly events: readonly RunEvent[];
  readonly complete: boolean;
  readonly reconnects: number;
}

/** Codes after which another poll cannot succeed. */
const FINAL_CODES = new Set(['not_found', 'forbidden', 'unauthenticated', 'validation']);

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === 'AbortError');
}

/**
 * Keeps what was delivered and decides what is new: a batch is sorted by sequence number and every sequence
 * number is delivered once. `after` is the highest sequence number seen, which is where a reconnect resumes.
 */
export class EventLog {
  private readonly seen = new Set<number>();
  private readonly delivered: RunEvent[] = [];
  private highest = -1;
  private done = false;

  constructor(private readonly onEvent: (event: RunEvent) => void) {}

  take(batch: RunEventsBatch): void {
    const fresh = batch.events.filter((event) => !this.seen.has(event.seq)).sort((a, b) => a.seq - b.seq);
    for (const event of fresh) {
      this.seen.add(event.seq);
      this.delivered.push(event);
      this.highest = Math.max(this.highest, event.seq);
      this.onEvent(event);
    }
    this.highest = Math.max(this.highest, batch.lastSeq);
    this.done = this.done || batch.complete;
  }

  get after(): number {
    return this.highest;
  }

  get complete(): boolean {
    return this.done;
  }

  get events(): readonly RunEvent[] {
    return [...this.delivered].sort((a, b) => a.seq - b.seq);
  }
}

export async function followRunEvents(
  source: RunEventSource,
  onEvent: (event: RunEvent) => void,
  options: FollowOptions,
): Promise<FollowResult> {
  const { signal } = options;
  const pause = options.sleep ?? realSleep;
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? 1_500;
  const maxStreamFailures = options.maxStreamFailures ?? 3;
  const reconnectDelayMs = options.reconnectDelayMs ?? 1_000;
  const giveUpAt = now() + options.deadlineMs;
  const log = new EventLog(onEvent);

  let mode: FollowMode = 'stream';
  let streamFailures = 0;
  let reconnects = 0;
  options.onMode?.('stream', 'first attempt');

  const switchToPolling = (reason: string) => {
    mode = 'poll';
    options.onMode?.('poll', reason);
  };

  while (!log.complete) {
    if (signal.aborted) throw new PlatformError('upstream_timeout', 'Following the run was cancelled.');
    if (now() > giveUpAt) {
      throw new PlatformError(
        'deadline_exceeded',
        `The run did not finish within ${Math.round(options.deadlineMs / 1000)} s.`,
      );
    }

    if (mode === 'stream') {
      const before = log.after;
      try {
        await source.stream(log.after, (batch) => log.take(batch), signal);
        // The server ended the stream. Before the run is complete that is a normal rotation: resume.
        streamFailures = log.after > before ? 0 : streamFailures + 1;
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        if (error instanceof StreamUnavailableError) {
          switchToPolling(error.message);
          continue;
        }
        if (isPlatformError(error) && FINAL_CODES.has(error.code)) throw error;
        streamFailures = log.after > before ? 1 : streamFailures + 1;
      }
      if (log.complete) break;
      if (streamFailures >= maxStreamFailures) {
        switchToPolling(`${streamFailures} stream attempts in a row brought nothing new`);
        continue;
      }
      reconnects += 1;
      await pause(reconnectDelayMs, signal);
      continue;
    }

    try {
      log.take(await source.poll(log.after, signal));
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      if (isPlatformError(error) && FINAL_CODES.has(error.code)) throw error;
      // Anything else (a time-out, a 5xx) is tried again at the next interval.
    }
    if (!log.complete) await pause(pollMs, signal);
  }

  return { events: log.events, complete: log.complete, reconnects };
}
