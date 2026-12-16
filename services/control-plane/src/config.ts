import {
  type ControlPlaneEnv,
  ControlPlaneEnvSchema,
  type ModelBinding,
  type ModelRole,
} from '@bosun/contracts';
import { z } from 'zod';
import { type AssetPaths, assetPaths } from './assets.ts';

/**
 * Configuration, parsed once at start-up. The deployment contract (`ControlPlaneEnvSchema`) is what the cell
 * stack sets; the two optional variables below only relocate files inside the image.
 */
const LocalEnvSchema = z.object({
  /** Root of the repository layout in the image. Defaults to three folders above the running module. */
  BOSUN_ASSETS_DIR: z.string().min(1).optional(),
  /** The RDS certificate bundle. Defaults to the copy the Dockerfile downloads. */
  RDS_CA_BUNDLE: z.string().min(1).optional(),
});

export interface Config {
  readonly env: ControlPlaneEnv;
  readonly assets: AssetPaths;
  /** The model behind each role, as the stage config set it. Model ids appear nowhere else in the service. */
  readonly models: Readonly<Record<ModelRole, ModelBinding>>;
}

export function loadConfig(source: NodeJS.ProcessEnv): Config {
  const env = ControlPlaneEnvSchema.parse(source);
  const local = LocalEnvSchema.parse(source);
  const base = assetPaths(local.BOSUN_ASSETS_DIR);
  return {
    env,
    assets: local.RDS_CA_BUNDLE === undefined ? base : { ...base, caBundle: local.RDS_CA_BUNDLE },
    models: modelsOf(env),
  };
}

export function modelsOf(
  env: Pick<
    ControlPlaneEnv,
    'MODEL_EXTRACT_ID' | 'MODEL_EXTRACT_FALLBACK_ID' | 'MODEL_AGENT_ID' | 'MODEL_AGENT_FALLBACK_ID'
  >,
): Record<ModelRole, ModelBinding> {
  return {
    extract: { modelId: env.MODEL_EXTRACT_ID, fallbackModelId: env.MODEL_EXTRACT_FALLBACK_ID },
    agent: { modelId: env.MODEL_AGENT_ID, fallbackModelId: env.MODEL_AGENT_FALLBACK_ID },
  };
}
