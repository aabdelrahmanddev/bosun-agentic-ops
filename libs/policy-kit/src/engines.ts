import type * as Dogwood from '@aws/dogwood-wasm';
import type * as Cedar from '@cedar-policy/cedar-wasm/nodejs';
import { PolicyKitError } from './errors.ts';

/**
 * The two official evaluators (D-009). Both are WebAssembly modules of several megabytes, so they are loaded
 * once by an explicit `init()` and not as a side effect of importing the kit. Everything after `init()` is
 * synchronous.
 */
export interface Engines {
  readonly cedar: typeof Cedar;
  readonly dogwood: typeof Dogwood;
}

let engines: Engines | undefined;

/** Loads both evaluators. Idempotent; await it once before any other call. */
export async function init(): Promise<void> {
  if (engines !== undefined) return;
  const [cedar, dogwood] = await Promise.all([
    import('@cedar-policy/cedar-wasm/nodejs'),
    import('@aws/dogwood-wasm'),
  ]);
  engines = { cedar, dogwood };
}

export function getEngines(): Engines {
  if (engines === undefined) {
    throw new PolicyKitError('not_initialised', 'policy-kit is not initialised: await init() first');
  }
  return engines;
}
