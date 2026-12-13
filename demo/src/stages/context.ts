import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { S3Client } from '@aws-sdk/client-s3';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SFNClient } from '@aws-sdk/client-sfn';
import type { RunId, StageName, TenantId } from '@bosun/contracts';
import { type DemoEnvironment, requireAdminDataset } from '../lib/aws.ts';
import { SessionPool } from '../lib/cognito.ts';
import type { EvidenceRecorder } from '../lib/evidence.ts';
import { PlatformClient } from '../lib/platform.ts';
import type { RunFacts, SandboxOutcome } from '../lib/run-facts.ts';
import { AdminClientSecretSchema, SandboxAdmin } from '../lib/sandbox.ts';
import { requireJsonSecret } from '../lib/secrets.ts';
import {
  type DemoUser,
  type DemoUserKey,
  demoUser,
  UserCredentialsSchema,
  userSecretName,
} from '../lib/users.ts';

/**
 * What every stage works with: the platform as each demo user, the sandbox's admin switches, the pool
 * account's bucket and state machines, the evidence file, and what earlier stages established. A stage that
 * starts the demo half-way (`--stage 5`) finds what it needs through the API instead of in `state`.
 */

export interface DemoState {
  ontologyVersion?: number;
  workflowVersion?: number;
  referenceFallback?: boolean;
  bundleHash?: string;
  runId?: RunId;
  facts?: RunFacts;
  sandbox?: SandboxOutcome;
  approval?: { approvalId: string; decidedBy: string; decidedAt: string };
  ownerRefusedReason?: string;
  audit?: { verified: boolean; recordCount: number };
  /** Whether the stage-6 custom policy reached confirmation, and the ceiling rule was refused. */
  customPolicyConfirmed?: boolean;
  ceilingRefused?: boolean;
}

export interface StageResult {
  readonly outcome: 'passed' | 'degraded' | 'failed';
  readonly notes: readonly string[];
}

export interface DemoContext {
  readonly environment: DemoEnvironment;
  readonly awsStage: StageName;
  readonly tenant: TenantId;
  readonly trigger: 'webhook' | 'api';
  readonly signal: AbortSignal;
  readonly evidence: EvidenceRecorder;
  /** Every model id the stage's configuration pins (`infra/lib/config.ts`), roles and fallbacks. */
  readonly pinnedModelIds: ReadonlySet<string>;
  readonly state: DemoState;
  /** The platform API as one of the demo users. */
  as(user: DemoUserKey): PlatformClient;
  sandbox(): Promise<SandboxAdmin>;
  /** Secrets Manager in the cell account, where the demo keeps its users' and its webhook's secrets. */
  readonly secrets: SecretsManagerClient;
  readonly s3: S3Client;
  readonly sfn: SFNClient;
}

/** The pinned ids from the stage configuration, whatever roles it defines. */
export function pinnedModelIds(environment: DemoEnvironment): Set<string> {
  const ids = new Set<string>();
  for (const role of Object.values(environment.target.loaded.config.models)) {
    ids.add(role.modelId);
    if (role.fallbackModelId !== undefined) ids.add(role.fallbackModelId);
  }
  return ids;
}

/** The platform API as each demo user, signed in with the credentials `demo seed` stored. */
export function signedInClients(environment: DemoEnvironment): {
  readonly as: (user: DemoUserKey) => PlatformClient;
  readonly secrets: SecretsManagerClient;
} {
  const awsStage = environment.target.stage;
  const secrets = new SecretsManagerClient(environment.config('cell'));
  const sessions = new SessionPool(
    {
      cognito: new CognitoIdentityProviderClient(environment.config('cell')),
      userPoolId: environment.addresses.userPoolId,
      clientId: environment.addresses.webClientId,
    },
    (user: DemoUser) =>
      requireJsonSecret(
        secrets,
        userSecretName(awsStage, user.key),
        UserCredentialsSchema,
        'Run make seed first.',
      ),
  );
  const clients = new Map<DemoUserKey, PlatformClient>();
  const as = (key: DemoUserKey): PlatformClient => {
    let client = clients.get(key);
    if (client === undefined) {
      const user = demoUser(key);
      client = new PlatformClient({
        baseUrl: environment.addresses.platformUrl,
        token: () => sessions.accessToken(user),
      });
      clients.set(key, client);
    }
    return client;
  };
  return { as, secrets };
}

/** The sandbox's admin client for a tenant's dataset. Its secret lives in the sandbox account. */
export async function createSandboxAdmin(
  environment: DemoEnvironment,
  tenant: TenantId,
): Promise<SandboxAdmin> {
  const dataset = requireAdminDataset(environment, tenant);
  const client = await requireJsonSecret(
    new SecretsManagerClient(environment.config('sandbox')),
    environment.addresses.sandboxAdminSecretArn,
    AdminClientSecretSchema,
    'Deploy the sandbox stack first.',
  );
  return new SandboxAdmin({
    apiUrl: environment.addresses.sandboxApiUrl,
    tokenEndpoint: environment.addresses.sandboxTokenEndpoint,
    client,
    dataset,
  });
}

export function createDemoContext(options: {
  readonly environment: DemoEnvironment;
  readonly tenant: TenantId;
  readonly trigger: 'webhook' | 'api';
  readonly signal: AbortSignal;
  readonly evidence: EvidenceRecorder;
}): DemoContext {
  const { environment } = options;
  const { as, secrets } = signedInClients(environment);
  let sandbox: Promise<SandboxAdmin> | undefined;
  return {
    environment,
    awsStage: environment.target.stage,
    tenant: options.tenant,
    trigger: options.trigger,
    signal: options.signal,
    evidence: options.evidence,
    pinnedModelIds: pinnedModelIds(environment),
    state: {},
    as,
    sandbox() {
      sandbox ??= createSandboxAdmin(environment, options.tenant);
      return sandbox;
    },
    secrets,
    s3: new S3Client(environment.config('pool')),
    sfn: new SFNClient(environment.config('pool')),
  };
}
