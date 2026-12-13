import { isPlatformError, type RunEvent } from '@bosun/contracts';
import { useEffect, useState } from 'react';
import { useServices } from '../app/services.ts';
import type { ApiClient, RunEventsBatch } from './client.ts';
import { isAbortError } from './transport.ts';

/** How often the log asks for new events when the server offers no stream (and after a stream breaks). */
export const POLL_MS = 1500;

/**
 * Adds `incoming` to `current`: ordered by sequence number, one entry per sequence number. A stream that
 * reconnects and a poll that overlaps both deliver events twice; the log must show each once.
 */
export function mergeEvents(
  current: readonly RunEvent[],
  incoming: readonly RunEvent[],
): readonly RunEvent[] {
  const known = new Set(current.map((event) => event.seq));
  const fresh = incoming.filter((event) => {
    if (known.has(event.seq)) {
      return false;
    }
    known.add(event.seq);
    return true;
  });
  if (fresh.length === 0) {
    return current;
  }
  return [...current, ...fresh].sort((a, b) => a.seq - b.seq);
}

export type FollowMode = 'stream' | 'poll';

export interface FollowHandlers {
  onBatch: (batch: RunEventsBatch) => void;
  /** How events are arriving. Changes to `poll` when there is no stream or it broke. */
  onMode?: (mode: FollowMode) => void;
  /** A poll failed. Following continues unless the error is final (the run is not there, access is refused). */
  onError?: (error: unknown) => void;
}

export interface FollowOptions {
  signal: AbortSignal;
  pollMs?: number;
}

const FINAL_CODES = new Set(['not_found', 'forbidden', 'unauthenticated', 'validation']);

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Follows a run's events from the beginning until the run is final or the signal aborts. It first asks for
 * a server-sent event stream; if there is none, or it ends before the run does, it polls "events after
 * sequence n" at a fixed interval, continuing from the last sequence number seen.
 */
export async function followRunEvents(
  client: ApiClient,
  runId: string,
  handlers: FollowHandlers,
  options: FollowOptions,
): Promise<void> {
  const { signal } = options;
  const pollMs = options.pollMs ?? POLL_MS;
  let after = -1;
  let complete = false;
  const take = (batch: RunEventsBatch) => {
    after = Math.max(after, batch.lastSeq);
    complete = complete || batch.complete;
    handlers.onBatch(batch);
  };

  try {
    handlers.onMode?.('stream');
    await client.streamRunEvents(runId, after, take, signal);
  } catch (error) {
    if (isAbortError(error)) {
      return;
    }
    // No stream, or it broke: polling takes over from the last sequence number seen.
  }

  if (!complete && !signal.aborted) {
    handlers.onMode?.('poll');
  }
  while (!complete && !signal.aborted) {
    try {
      take(await client.call('listRunEvents', { params: { runId }, query: { after } }, { signal }));
    } catch (error) {
      if (isAbortError(error)) {
        return;
      }
      handlers.onError?.(error);
      if (isPlatformError(error) && FINAL_CODES.has(error.code)) {
        return;
      }
    }
    if (!complete) {
      await wait(pollMs, signal);
    }
  }
}

export interface RunEventsState {
  events: readonly RunEvent[];
  /** The run is final and every event has arrived. */
  complete: boolean;
  /** `undefined` until the first answer. */
  mode: FollowMode | undefined;
  /** Whether at least one batch has arrived, so an empty log can be told from a loading one. */
  loaded: boolean;
  error: unknown;
}

const EMPTY: RunEventsState = {
  events: [],
  complete: false,
  mode: undefined,
  loaded: false,
  error: undefined,
};

/** The live events of one run, for as long as the component is mounted. */
export function useRunEvents(runId: string | undefined): RunEventsState {
  const { api } = useServices();
  const [state, setState] = useState<RunEventsState>(EMPTY);

  useEffect(() => {
    setState(EMPTY);
    if (runId === undefined) {
      return;
    }
    const controller = new AbortController();
    void followRunEvents(
      api,
      runId,
      {
        onBatch: (batch) =>
          setState((current) => ({
            ...current,
            events: mergeEvents(current.events, batch.events),
            complete: current.complete || batch.complete,
            loaded: true,
            error: undefined,
          })),
        onMode: (mode) => setState((current) => ({ ...current, mode })),
        onError: (error) => setState((current) => ({ ...current, error })),
      },
      { signal: controller.signal },
    );
    return () => controller.abort();
  }, [api, runId]);

  return state;
}
