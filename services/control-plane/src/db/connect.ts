import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { readRegistrySecret } from '../adapters/aws/secrets.ts';
import type { AssetPaths } from '../assets.ts';
import { loadMigrations } from './migrate.ts';
import { PgDb } from './pg.ts';

/**
 * Opens the registry from the deployment's environment: `DB_SECRET_ARN` names the secret with host, port, user
 * and password, `DB_NAME` the database. Used by the service and by the `migrate` and `seed` entry points, which
 * run as one-off tasks of the same task definition inside the VPC.
 */
export async function openRegistry(env: {
  region: string;
  secretArn: string;
  database: string;
  assets: AssetPaths;
  maxConnections?: number;
}): Promise<PgDb> {
  const secret = await readRegistrySecret(new SecretsManagerClient({ region: env.region }), env.secretArn);
  return new PgDb(
    {
      secret,
      database: env.database,
      caBundlePath: env.assets.caBundle,
      ...(env.maxConnections === undefined ? {} : { maxConnections: env.maxConnections }),
    },
    loadMigrations(env.assets.migrations),
  );
}
