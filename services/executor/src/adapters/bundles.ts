import {
  bundleObjectKey,
  type DeploymentRecord,
  DeploymentRecordSchema,
  deploymentRecordObjectKey,
  PlatformError,
  type ReleaseBundle,
  ReleaseBundleSchema,
  Sha256HexSchema,
} from '@bosun/contracts';
import { checkBundleIntegrity } from '@bosun/core';
import type { BundleCache, TenantScope } from '../ports.ts';

/**
 * Release bundles from the tenant's bundle prefix, checked with `checkBundleIntegrity` against their own
 * hash before first use and then kept for the life of the execution environment (a bundle never changes:
 * its key is its hash). The deployment record of a tenant environment is kept for a minute; a task that
 * misses a bundle or a target in it asks for a fresh read before it refuses (`deployedBundle` in run.ts).
 */

const BUNDLES_KEPT = 16;
const DEPLOYMENT_CACHE_MS = 60_000;

export function bundleCache(options: { readonly now?: () => number } = {}): BundleCache {
  const now = options.now ?? (() => Date.now());
  const bundles = new Map<string, ReleaseBundle>();
  const deployments = new Map<string, { record: DeploymentRecord; until: number }>();
  return {
    async get(scope: TenantScope, bundleHash: string) {
      const hash = Sha256HexSchema.parse(bundleHash);
      const key = bundleObjectKey(scope.tenantId, hash);
      const cached = bundles.get(key);
      if (cached !== undefined) return cached;
      const text = await scope.objects.getText(key);
      if (text === undefined)
        throw new PlatformError('not_found', 'The release bundle of the run is missing.');
      const bundle = ReleaseBundleSchema.parse(JSON.parse(text));
      const integrity = checkBundleIntegrity(bundle);
      if (!integrity.intact || bundle.bundleHash !== hash) {
        throw new PlatformError('isolation_violation', 'The release bundle does not match its hash.');
      }
      if (bundles.size >= BUNDLES_KEPT) bundles.clear();
      bundles.set(key, bundle);
      return bundle;
    },
    async deployment(scope: TenantScope, options: { readonly fresh?: boolean } = {}) {
      const key = deploymentRecordObjectKey(scope.tenantId, scope.environment);
      const cached = deployments.get(key);
      if (options.fresh !== true && cached !== undefined && cached.until > now()) return cached.record;
      const text = await scope.objects.getText(key);
      if (text === undefined) {
        throw new PlatformError('not_found', 'The tenant environment has no deployment record.');
      }
      const record = DeploymentRecordSchema.parse(JSON.parse(text));
      deployments.set(key, { record, until: now() + DEPLOYMENT_CACHE_MS });
      return record;
    },
  };
}
