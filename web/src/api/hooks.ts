import type { RouteName, RouteResponse } from '@bosun/contracts';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useServices } from '../app/services.ts';
import type { QuerySnapshot } from './cache.ts';
import type { CallInput } from './client.ts';
import { isAbortError } from './transport.ts';

export interface QueryState<Data> extends QuerySnapshot<Data> {
  refetch: () => void;
}

export interface QueryOptions {
  /** Fetch again this often while the query is in view. */
  refetchMs?: number;
}

const IDLE: QuerySnapshot<never> = { status: 'loading', data: undefined, error: undefined };
const noop = () => undefined;
const subscribeToNothing = () => noop;

/**
 * Reads a GET route through the cache. Pass `null` as the input while what the call depends on is not known
 * yet; the query then stays in `loading` without calling.
 */
export function useRoute<Name extends RouteName>(
  name: Name,
  input: CallInput<Name> | null,
  options: QueryOptions = {},
): QueryState<RouteResponse<Name>> {
  const { cache } = useServices();
  const key = input === null ? null : JSON.stringify(input);
  // The key says whether the input changed; the object itself is new on every render.
  const latest = useRef(input);
  latest.current = input;

  const subscribe = useCallback(
    (listener: () => void) => {
      const current = latest.current;
      return key === null || current === null ? noop : cache.subscribe(name, key, current, listener);
    },
    [cache, name, key],
  );
  const getSnapshot = useCallback((): QuerySnapshot<RouteResponse<Name>> => {
    const current = latest.current;
    return key === null || current === null ? IDLE : cache.snapshot(name, key, current);
  }, [cache, name, key]);

  const snapshot = useSyncExternalStore(key === null ? subscribeToNothing : subscribe, getSnapshot);

  const refetch = useCallback(() => {
    const current = latest.current;
    if (key !== null && current !== null) {
      cache.refetch(name, key, current);
    }
  }, [cache, name, key]);

  const { refetchMs } = options;
  useEffect(() => {
    if (refetchMs === undefined || key === null) {
      return;
    }
    const timer = window.setInterval(refetch, refetchMs);
    return () => window.clearInterval(timer);
  }, [refetch, refetchMs, key]);

  return useMemo(() => ({ ...snapshot, refetch }), [snapshot, refetch]);
}

export interface MutationState<Name extends RouteName> {
  /** Makes the call. Resolves to the response, or to `undefined` when it failed (the error is in `error`). */
  run: (input: CallInput<Name>) => Promise<RouteResponse<Name> | undefined>;
  pending: boolean;
  error: unknown;
  reset: () => void;
}

/** A call that changes something. On success the named routes are fetched again wherever they are shown. */
export function useMutation<Name extends RouteName>(
  name: Name,
  invalidates: readonly RouteName[] = [],
): MutationState<Name> {
  const { api, cache } = useServices();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const stale = useRef(invalidates);
  stale.current = invalidates;

  const run = useCallback(
    async (input: CallInput<Name>) => {
      setPending(true);
      setError(undefined);
      try {
        const args: [CallInput<Name>] = [input];
        const response = await api.call(name, ...args);
        cache.invalidate(stale.current);
        return response;
      } catch (caught) {
        if (!isAbortError(caught) && mounted.current) {
          setError(caught);
        }
        return undefined;
      } finally {
        if (mounted.current) {
          setPending(false);
        }
      }
    },
    [api, cache, name],
  );

  const reset = useCallback(() => setError(undefined), []);
  return { run, pending, error, reset };
}
