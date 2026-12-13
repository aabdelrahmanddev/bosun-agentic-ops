import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import {
  type CrossAccountRole,
  crossAccountRoleName,
  type Environment,
  PersonaSchema,
  PlatformError,
  personaRoleName,
  type StageName,
  TAG_KEYS,
  type TenantId,
} from '@bosun/contracts';

/**
 * Sessions in the pool account's `deployer`, `starter` and `reader` roles, the only way the control plane reaches a
 * tenant slice (§9.2). `starter` and `reader` sessions carry the tenant (and environment, when known) as session
 * tags, which their policies key every resource on, so a session cannot reach another tenant's data even if the
 * code asked for it. Sessions are cached per role and tags until shortly before they expire.
 */

export interface AwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken: string;
  readonly expiration: Date;
}

/** An SDK credential provider: the SDK calls it and refreshes when `expiration` comes near. */
export type CredentialProvider = () => Promise<AwsCredentials>;

export interface SessionScope {
  readonly tenantId?: TenantId;
  readonly environment?: Environment;
}

/** Ask for a fresh session this long before the cached one expires. */
const REFRESH_MARGIN_MS = 5 * 60_000;
const SESSION_SECONDS = 3600;

export class PoolSessions {
  readonly #sts: STSClient;
  readonly #stage: StageName;
  readonly #poolAccountId: string;
  readonly #cache = new Map<string, Promise<AwsCredentials>>();

  constructor(options: { region: string; stage: StageName; poolAccountId: string }) {
    this.#sts = new STSClient({ region: options.region });
    this.#stage = options.stage;
    this.#poolAccountId = options.poolAccountId;
  }

  /** A credential provider for one role, scoped by session tags for `starter` and `reader`. */
  provider(role: CrossAccountRole, scope: SessionScope = {}): CredentialProvider {
    if (role !== 'deployer' && scope.tenantId === undefined) {
      throw new PlatformError('internal', `A ${role} session needs a tenant.`);
    }
    const key = `${role}|${scope.tenantId ?? ''}|${scope.environment ?? ''}`;
    return async () => {
      const cached = this.#cache.get(key);
      if (cached !== undefined) {
        const credentials = await cached.catch(() => undefined);
        if (credentials !== undefined && credentials.expiration.getTime() - Date.now() > REFRESH_MARGIN_MS)
          return credentials;
      }
      const fresh = this.#assume(role, scope);
      this.#cache.set(key, fresh);
      return fresh;
    };
  }

  /**
   * A session in a persona's role of the tenant (`personaRoleName`): context queries are signed with it, so the
   * data layer filters the answer for that persona and nothing the control plane does can widen it.
   */
  personaProvider(tenantId: TenantId, persona: string): CredentialProvider {
    const key = `persona|${tenantId}|${persona}`;
    const roleArn = `arn:aws:iam::${this.#poolAccountId}:role/${personaRoleName(this.#stage, tenantId, PersonaSchema.parse(persona))}`;
    return async () => {
      const cached = this.#cache.get(key);
      if (cached !== undefined) {
        const credentials = await cached.catch(() => undefined);
        if (credentials !== undefined && credentials.expiration.getTime() - Date.now() > REFRESH_MARGIN_MS)
          return credentials;
      }
      const fresh = this.#assumeArn(roleArn, `cp-persona-${tenantId}`, []);
      this.#cache.set(key, fresh);
      return fresh;
    };
  }

  async #assume(role: CrossAccountRole, scope: SessionScope): Promise<AwsCredentials> {
    const tags =
      role === 'deployer'
        ? []
        : [
            ...(scope.tenantId === undefined ? [] : [{ Key: TAG_KEYS.tenant, Value: scope.tenantId }]),
            ...(scope.environment === undefined
              ? []
              : [{ Key: TAG_KEYS.environment, Value: scope.environment }]),
          ];
    return this.#assumeArn(
      `arn:aws:iam::${this.#poolAccountId}:role/${crossAccountRoleName(this.#stage, role)}`,
      // Visible in CloudTrail of the pool account: which role, for which tenant.
      `cp-${role}-${scope.tenantId ?? 'all'}`,
      tags,
    );
  }

  async #assumeArn(
    roleArn: string,
    sessionName: string,
    tags: { Key: string; Value: string }[],
  ): Promise<AwsCredentials> {
    const output = await this.#sts.send(
      new AssumeRoleCommand({
        RoleArn: roleArn,
        RoleSessionName: sessionName.slice(0, 64),
        DurationSeconds: SESSION_SECONDS,
        ...(tags.length === 0 ? {} : { Tags: tags }),
      }),
    );
    const credentials = output.Credentials;
    if (
      credentials?.AccessKeyId === undefined ||
      credentials.SecretAccessKey === undefined ||
      credentials.SessionToken === undefined ||
      credentials.Expiration === undefined
    ) {
      throw new PlatformError('internal', `AssumeRole into ${roleArn} returned no credentials.`);
    }
    return {
      accessKeyId: credentials.AccessKeyId,
      secretAccessKey: credentials.SecretAccessKey,
      sessionToken: credentials.SessionToken,
      expiration: credentials.Expiration,
    };
  }
}
