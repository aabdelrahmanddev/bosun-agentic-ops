import {
  bundleObjectKey,
  PlatformError,
  type ReleaseBundle,
  ReleaseBundleSchema,
  type Sha256Hex,
  type TenantId,
} from '@bosun/contracts';
import { checkBundleIntegrity } from '@bosun/core';

/**
 * Release bundles by hash, read from the tenant's prefix of the data bucket and checked before use.
 *
 * A bundle is immutable and named by the hash of its manifest, so a cached bundle can never be stale: the cache
 * needs no expiry, only a bound on its size.
 */

/** Reads an object of the data bucket as text. */
export type BundleObjectSource = (key: string, signal: AbortSignal) => Promise<string>;

export interface BundleStore {
  load(tenantId: TenantId, bundleHash: Sha256Hex, signal: AbortSignal): Promise<ReleaseBundle>;
}

const MAX_CACHED_BUNDLES = 16;

export function createBundleStore(source: BundleObjectSource): BundleStore {
  // Insertion order is recency order: a hit is re-inserted, and the oldest entry is evicted first.
  const cache = new Map<string, ReleaseBundle>();

  return {
    async load(tenantId, bundleHash, signal) {
      const key = bundleObjectKey(tenantId, bundleHash);
      const hit = cache.get(key);
      if (hit !== undefined) {
        cache.delete(key);
        cache.set(key, hit);
        return hit;
      }
      const text = await source(key, signal);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new PlatformError('internal', 'The release bundle is not JSON.');
      }
      const parsed = ReleaseBundleSchema.safeParse(json);
      if (!parsed.success)
        throw new PlatformError('internal', 'The release bundle does not match its schema.');
      const bundle = parsed.data;
      if (bundle.bundleHash !== bundleHash) {
        throw new PlatformError('internal', 'The release bundle is stored under another hash.');
      }
      const integrity = checkBundleIntegrity(bundle);
      if (!integrity.intact) {
        throw new PlatformError(
          'internal',
          `The release bundle failed its integrity check (${integrity.part}).`,
        );
      }
      cache.set(key, bundle);
      if (cache.size > MAX_CACHED_BUNDLES) {
        const oldest = cache.keys().next();
        if (oldest.done !== true) cache.delete(oldest.value);
      }
      return bundle;
    },
  };
}
