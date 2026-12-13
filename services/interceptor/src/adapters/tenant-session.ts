import { AssumeRoleCommand, type STSClient } from '@aws-sdk/client-sts';
import { type Environment, TAG_KEYS, type TenantId } from '@bosun/contracts';

/**
 * Credentials of the tenant-scoped session (§9.2). The session role's policies allow only the partitions,
 * objects and parameters whose names start with the tenant and environment of the session tags, so every
 * client built on these credentials is held to this tenant by IAM, whatever the code asks for.
 *
 * The credentials are cached until shortly before they expire, and a refresh in progress is shared by every
 * caller that needs it.
 */

/** Refresh this long before expiry, so a call never starts on credentials about to lapse. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const SESSION_SECONDS = 3600;
const STS_TIMEOUT_MS = 3000;

/** The credential shape every AWS SDK v3 client accepts from a provider function. */
export interface SessionCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken: string;
  readonly expiration: Date;
}
export type SessionCredentialsProvider = () => Promise<SessionCredentials>;

export function tenantSessionCredentials(options: {
  readonly sts: STSClient;
  readonly roleArn: string;
  readonly tenantId: TenantId;
  readonly environment: Environment;
  /** Shown in CloudTrail as the session name: which component asked. */
  readonly component: string;
  readonly now?: () => number;
}): SessionCredentialsProvider {
  const now = options.now ?? (() => Date.now());
  let cached: SessionCredentials | undefined;
  let pending: Promise<SessionCredentials> | undefined;

  const assume = async (): Promise<SessionCredentials> => {
    const output = await options.sts.send(
      new AssumeRoleCommand({
        RoleArn: options.roleArn,
        RoleSessionName: `${options.component}-${options.tenantId}-${options.environment}`.slice(0, 64),
        DurationSeconds: SESSION_SECONDS,
        // Exactly the two tag keys the trust policy accepts.
        Tags: [
          { Key: TAG_KEYS.tenant, Value: options.tenantId },
          { Key: TAG_KEYS.environment, Value: options.environment },
        ],
      }),
      { abortSignal: AbortSignal.timeout(STS_TIMEOUT_MS) },
    );
    const credentials = output.Credentials;
    if (
      credentials?.AccessKeyId === undefined ||
      credentials.SecretAccessKey === undefined ||
      credentials.SessionToken === undefined ||
      credentials.Expiration === undefined
    ) {
      throw new Error('STS returned no complete credentials for the tenant session.');
    }
    return {
      accessKeyId: credentials.AccessKeyId,
      secretAccessKey: credentials.SecretAccessKey,
      sessionToken: credentials.SessionToken,
      expiration: credentials.Expiration,
    };
  };

  return async () => {
    if (cached !== undefined && cached.expiration.getTime() - REFRESH_MARGIN_MS > now()) return cached;
    pending ??= assume().finally(() => {
      pending = undefined;
    });
    cached = await pending;
    return cached;
  };
}
