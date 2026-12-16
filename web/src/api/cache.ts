import type { AnyRouteName, AnyRouteRequest, AnyRouteResponse } from '@bosun/contracts';
import type { ApiClient } from './client.ts';
import { isAbortError } from './transport.ts';

export interface QuerySnapshot<Data> {
  /** `loading` until the first answer; `ready` from then on, also while a refetch is under way. */
  status: 'loading' | 'error' | 'ready';
  data: Data | undefined;
  error: unknown;
}

interface Entry<Name extends AnyRouteName> {
  input: AnyRouteRequest<Name>;
  snapshot: QuerySnapshot<AnyRouteResponse<Name>>;
  listeners: Set<() => void>;
  /** The call under way, if any. */
  controller: AbortController | undefined;
  /** The data, if any, is older than a change the app knows about. */
  stale: boolean;
}

/** Entries per route, so that an entry's data has the type of its route's response without a cast. */
type Store<Names extends AnyRouteName = AnyRouteName> = { [Name in Names]?: Map<string, Entry<Name>> };

const LOADING: QuerySnapshot<never> = { status: 'loading', data: undefined, error: undefined };

/**
 * A small cache of GET routes, keyed by route and input. Screens that show the same thing share one call;
 * a mutation names the routes it makes stale, and those in view are fetched again.
 */
export class RouteCache {
  private readonly store: Store = {};

  constructor(private readonly client: ApiClient) {}

  private entry<Name extends AnyRouteName>(
    name: Name,
    key: string,
    input: AnyRouteRequest<Name>,
  ): Entry<Name> {
    // Seen through the route in hand, the store's slot has exactly that route's entry type.
    const store: Store<Name> = this.store;
    const entries = store[name] ?? new Map<string, Entry<Name>>();
    store[name] = entries;
    const existing = entries.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const created: Entry<Name> = {
      input,
      snapshot: LOADING,
      listeners: new Set(),
      controller: undefined,
      stale: true,
    };
    entries.set(key, created);
    return created;
  }

  private publish<Name extends AnyRouteName>(
    entry: Entry<Name>,
    snapshot: QuerySnapshot<AnyRouteResponse<Name>>,
  ) {
    entry.snapshot = snapshot;
    for (const listener of entry.listeners) {
      listener();
    }
  }

  private load<Name extends AnyRouteName>(name: Name, entry: Entry<Name>): void {
    entry.controller?.abort();
    const controller = new AbortController();
    entry.controller = controller;
    entry.stale = false;
    // The rest arguments of `call` depend on the route; a one-element tuple fits both of its forms.
    const args: [AnyRouteRequest<Name>, { signal: AbortSignal }] = [
      entry.input,
      { signal: controller.signal },
    ];
    this.client.call(name, ...args).then(
      (data) => {
        if (entry.controller === controller) {
          entry.controller = undefined;
          this.publish(entry, { status: 'ready', data, error: undefined });
        }
      },
      (error: unknown) => {
        if (entry.controller !== controller || isAbortError(error)) {
          return;
        }
        entry.controller = undefined;
        // A failed refresh keeps what was on screen; only a first load turns into the error state.
        const previous = entry.snapshot.data;
        this.publish(
          entry,
          previous === undefined
            ? { status: 'error', data: undefined, error }
            : { status: 'ready', data: previous, error },
        );
      },
    );
  }

  snapshot<Name extends AnyRouteName>(
    name: Name,
    key: string,
    input: AnyRouteRequest<Name>,
  ): QuerySnapshot<AnyRouteResponse<Name>> {
    return this.entry(name, key, input).snapshot;
  }

  subscribe<Name extends AnyRouteName>(
    name: Name,
    key: string,
    input: AnyRouteRequest<Name>,
    listener: () => void,
  ): () => void {
    const entry = this.entry(name, key, input);
    entry.listeners.add(listener);
    if (entry.stale && entry.controller === undefined) {
      this.load(name, entry);
    }
    return () => {
      entry.listeners.delete(listener);
      if (entry.listeners.size === 0 && entry.controller !== undefined) {
        // Nobody is waiting for the answer any more: cancel the call and fetch again when someone is.
        entry.controller.abort();
        entry.controller = undefined;
        entry.stale = true;
      }
    };
  }

  /** Fetches one entry again, whether or not it is stale. */
  refetch<Name extends AnyRouteName>(name: Name, key: string, input: AnyRouteRequest<Name>): void {
    this.load(name, this.entry(name, key, input));
  }

  private invalidateRoute<Name extends AnyRouteName>(name: Name): void {
    const store: Store<Name> = this.store;
    for (const entry of store[name]?.values() ?? []) {
      entry.stale = true;
      if (entry.listeners.size > 0) {
        this.load(name, entry);
      }
    }
  }

  /** Marks every entry of the named routes stale and fetches those in view again. */
  invalidate(names: readonly AnyRouteName[]): void {
    for (const name of names) {
      this.invalidateRoute(name);
    }
  }
}
