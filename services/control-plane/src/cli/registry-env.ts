import { z } from 'zod';
import { type AssetPaths, assetPaths } from '../assets.ts';

/**
 * What the one-off entry points (`migrate`, `seed`) need: the registry only. They run as tasks of the service's
 * task definition with a command override, so the service's environment is there too, but only these are read.
 */
const RegistryEnvSchema = z.object({
  AWS_REGION: z.string().min(1),
  DB_SECRET_ARN: z.string().min(1),
  DB_NAME: z.string().min(1),
  BOSUN_ASSETS_DIR: z.string().min(1).optional(),
  RDS_CA_BUNDLE: z.string().min(1).optional(),
});

export function registryEnv(source: NodeJS.ProcessEnv): {
  region: string;
  secretArn: string;
  database: string;
  assets: AssetPaths;
} {
  const env = RegistryEnvSchema.parse(source);
  const base = assetPaths(env.BOSUN_ASSETS_DIR);
  return {
    region: env.AWS_REGION,
    secretArn: env.DB_SECRET_ARN,
    database: env.DB_NAME,
    assets: env.RDS_CA_BUNDLE === undefined ? base : { ...base, caBundle: env.RDS_CA_BUNDLE },
  };
}
