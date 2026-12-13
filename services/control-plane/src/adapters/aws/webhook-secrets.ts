import {
  CreateSecretCommand,
  GetSecretValueCommand,
  InvalidRequestException,
  ResourceNotFoundException,
  type SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import {
  PlatformError,
  PROJECT_TAG_VALUE,
  type StageName,
  TAG_KEYS,
  type TenantId,
  webhookSecretName,
} from '@bosun/contracts';
import type { Clock } from '@bosun/core';
import type { WebhookSecrets } from '../../ports/aws.ts';

/**
 * Webhook signing secrets in Secrets Manager (D-028), in the cell account where the service runs: the task role
 * may create, tag, read and delete secrets under `bosun/<stage>/*\/webhooks/*` and nothing else there.
 *
 * Each secret carries `project` and `env`, the tags `make destroy` checks before it deletes one, and
 * `bosun:tenant`. A value read is kept in memory for at most five minutes, so a busy endpoint does not call
 * Secrets Manager on every delivery and a rotated or deleted secret stops verifying within that time.
 */

/** How long a value read stays in memory. */
export const WEBHOOK_SECRET_CACHE_MS = 5 * 60 * 1000;

interface Cached {
  readonly value: string;
  readonly until: number;
}

export class SecretsManagerWebhookSecrets implements WebhookSecrets {
  readonly #stage: StageName;
  readonly #client: SecretsManagerClient;
  readonly #clock: Clock;
  readonly #cache = new Map<string, Cached>();

  constructor(stage: StageName, client: SecretsManagerClient, clock: Clock) {
    this.#stage = stage;
    this.#client = client;
    this.#clock = clock;
  }

  async create(request: {
    tenantId: TenantId;
    hookId: string;
    secret: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const name = webhookSecretName(this.#stage, request.tenantId, request.hookId);
    await this.#client.send(
      new CreateSecretCommand({
        Name: name,
        SecretString: request.secret,
        Description: `Signing secret of webhook ${request.hookId} of tenant ${request.tenantId}.`,
        Tags: [
          { Key: TAG_KEYS.project, Value: PROJECT_TAG_VALUE },
          { Key: TAG_KEYS.stage, Value: this.#stage },
          { Key: TAG_KEYS.tenant, Value: request.tenantId },
        ],
      }),
      request.signal === undefined ? {} : { abortSignal: request.signal },
    );
    this.#cache.set(name, { value: request.secret, until: this.#now() + WEBHOOK_SECRET_CACHE_MS });
    return name;
  }

  async read(request: {
    tenantId: TenantId;
    hookId: string;
    signal?: AbortSignal;
  }): Promise<string | undefined> {
    const name = webhookSecretName(this.#stage, request.tenantId, request.hookId);
    const cached = this.#cache.get(name);
    if (cached !== undefined && cached.until > this.#now()) return cached.value;
    this.#cache.delete(name);
    let value: string | undefined;
    try {
      const output = await this.#client.send(
        new GetSecretValueCommand({ SecretId: name }),
        request.signal === undefined ? {} : { abortSignal: request.signal },
      );
      value = output.SecretString;
    } catch (error) {
      // Not there, or scheduled for deletion (Secrets Manager answers the latter with InvalidRequestException).
      if (error instanceof ResourceNotFoundException || error instanceof InvalidRequestException)
        return undefined;
      throw new PlatformError('upstream_timeout', 'The webhook signing secret could not be read.', {
        cause: error,
      });
    }
    if (value === undefined || value === '') return undefined;
    this.#cache.set(name, { value, until: this.#now() + WEBHOOK_SECRET_CACHE_MS });
    return value;
  }

  #now(): number {
    return this.#clock.now().getTime();
  }
}
