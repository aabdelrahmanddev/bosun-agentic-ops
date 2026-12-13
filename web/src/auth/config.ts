import { PlatformError } from '@bosun/contracts';
import { z } from 'zod';

/**
 * What differs between stages, loaded at run time from `/config.json` so that one build serves every stage.
 * The deployment writes that file next to the app. Nothing in it is a secret: a browser app has none.
 */
export const RuntimeConfigSchema = z.object({
  /** `dev`, `demo`. Shown in the footer. */
  stage: z.string().min(1).max(40),
  /** Origin of the control-plane API, without a trailing slash. */
  apiBaseUrl: z.url().refine((value) => !value.endsWith('/'), 'must not end with "/"'),
  oidc: z.object({
    /** The issuer of the Amazon Cognito user pool. */
    authority: z.url(),
    /** The public app client. It has no secret; the code exchange is protected by PKCE. */
    clientId: z.string().min(1),
    scope: z.string().min(1).default('openid email profile'),
    /**
     * Where to send the browser after the local session is removed, to end the session at the identity
     * provider as well. Without it, signing out is local to this tab.
     */
    signOutUrl: z.url().optional(),
  }),
});
export type RuntimeConfig = z.infer<typeof RuntimeConfigSchema>;

export const CONFIG_PATH = '/config.json';

export async function loadRuntimeConfig(
  signal: AbortSignal,
  doFetch: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<RuntimeConfig> {
  const response = await doFetch(CONFIG_PATH, { cache: 'no-store', signal });
  if (!response.ok) {
    throw new PlatformError('internal', `The configuration file answered with status ${response.status}.`);
  }
  const body: unknown = await response.json();
  const parsed = RuntimeConfigSchema.safeParse(body);
  if (!parsed.success) {
    throw new PlatformError(
      'internal',
      `The configuration file is not valid: ${z.prettifyError(parsed.error)}`,
    );
  }
  return parsed.data;
}
