import type { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import type { StageConfig, StageName, TenantId, WorkflowName } from '@bosun/contracts';
import { z } from 'zod';
import type { PlatformClient } from './platform.ts';
import { projectTags, readJsonSecret, writeJsonSecret } from './secrets.ts';

/**
 * The webhook the carrier script posts to. The platform shows a hook's signing secret once, when the hook is
 * created; the demo keeps it in Secrets Manager (cell account, project tags) so that rehearsals reuse one hook
 * instead of creating a new one each time. A hook that no longer exists on the platform is replaced.
 */

const StoredHookSchema = z.object({ hookId: z.string().min(1), secret: z.string().min(32) });
export type StoredHook = z.infer<typeof StoredHookSchema>;

export function hookSecretName(stage: StageName, tenant: TenantId, workflow: WorkflowName): string {
  return `bosun/${stage}/demo/hooks/${tenant}-${workflow}`;
}

export async function ensureHook(options: {
  readonly platform: PlatformClient;
  readonly secrets: SecretsManagerClient;
  readonly config: StageConfig;
  readonly tenant: TenantId;
  readonly workflow: WorkflowName;
  readonly signal: AbortSignal;
}): Promise<StoredHook & { created: boolean; path: string }> {
  const { platform, workflow, signal } = options;
  const name = hookSecretName(options.config.stage, options.tenant, workflow);
  const stored = await readJsonSecret(options.secrets, name, StoredHookSchema);
  const trigger = await platform.call(
    'getWorkflowTrigger',
    { params: { name: workflow }, query: { environment: 'test' } },
    { signal },
  );
  const live = stored === undefined ? undefined : trigger.hooks.find((hook) => hook.hookId === stored.hookId);
  if (stored !== undefined && live !== undefined) return { ...stored, created: false, path: live.path };
  // Not retried: a lost answer would leave a hook whose secret nobody has; the next run makes another.
  const { hook, secret } = await platform.call(
    'createWorkflowHook',
    { params: { name: workflow }, body: { environment: 'test' } },
    { signal },
  );
  await writeJsonSecret(
    options.secrets,
    name,
    { hookId: hook.hookId, secret },
    `Signing secret of the demo's webhook for ${workflow} in test.`,
    projectTags(options.config),
  );
  return { hookId: hook.hookId, secret, created: true, path: hook.path };
}
