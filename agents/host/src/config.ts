import { AgentHostEnvSchema, ModelProfilesJsonSchema } from '@bosun/contracts';
import type { z } from 'zod';

/**
 * The host's environment. The guardrail comes with both of its variables or neither: a host that was meant to
 * screen its model calls must not start without screening them. `MODEL_PROFILES` is parsed here, so a host
 * whose profile map is not one does not start.
 */
export const HostConfigSchema = AgentHostEnvSchema.extend({ MODEL_PROFILES: ModelProfilesJsonSchema }).refine(
  (env) => (env.GUARDRAIL_ID === undefined) === (env.GUARDRAIL_VERSION === undefined),
  'GUARDRAIL_ID and GUARDRAIL_VERSION are set together',
);
export type HostConfig = z.infer<typeof HostConfigSchema>;

/** Parses the process environment. A host with a wrong environment must not start, so this throws. */
export function loadHostConfig(env: Readonly<Record<string, string | undefined>>): HostConfig {
  const parsed = HostConfigSchema.safeParse(env);
  if (!parsed.success) {
    // Name the variables only: a value could be a secret that was put in the wrong variable.
    const names = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.') || '(root)'))];
    throw new Error(`Invalid agent host environment: ${names.join(', ')}`);
  }
  return parsed.data;
}
