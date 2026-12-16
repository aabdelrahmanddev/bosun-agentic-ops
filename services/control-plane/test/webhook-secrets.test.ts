import {
  CreateSecretCommand,
  GetSecretValueCommand,
  InvalidRequestException,
  ResourceNotFoundException,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { TenantIdSchema } from '@bosun/contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  SecretsManagerWebhookSecrets,
  WEBHOOK_SECRET_CACHE_MS,
} from '../src/adapters/aws/webhook-secrets.ts';

/** The Secrets Manager adapter for webhook signing secrets (D-028), against a stubbed client. */

const hanse = TenantIdSchema.parse('hanse');
const hookId = 'hk_01J00000000000000000000000';
const name = `bosun/dev/hanse/webhooks/${hookId}`;

function setup(answer: (command: unknown) => unknown) {
  const client = new SecretsManagerClient({ region: 'us-east-1' });
  const sent: unknown[] = [];
  vi.spyOn(client, 'send').mockImplementation((async (command: unknown) => {
    sent.push(command);
    return answer(command);
  }) as never);
  let now = Date.parse('2026-12-13T10:00:00.000Z');
  const clock = { now: () => new Date(now) };
  const secrets = new SecretsManagerWebhookSecrets('dev', client, clock);
  return { secrets, sent, advance: (ms: number) => (now += ms) };
}

describe('SecretsManagerWebhookSecrets', () => {
  it('creates the secret under the hook’s name with the tags destroy checks and the tenant tag', async () => {
    const { secrets, sent } = setup(() => ({}));
    expect(await secrets.create({ tenantId: hanse, hookId, secret: 's'.repeat(64) })).toBe(name);
    const [command] = sent;
    expect(command).toBeInstanceOf(CreateSecretCommand);
    expect((command as CreateSecretCommand).input).toMatchObject({
      Name: name,
      SecretString: 's'.repeat(64),
      Tags: [
        { Key: 'project', Value: 'workflow-os' },
        { Key: 'env', Value: 'dev' },
        { Key: 'bosun:tenant', Value: 'hanse' },
      ],
    });
  });

  it('reads a secret once and keeps it for at most five minutes', async () => {
    const { secrets, sent, advance } = setup(() => ({ SecretString: 'k'.repeat(64) }));
    expect(await secrets.read({ tenantId: hanse, hookId })).toBe('k'.repeat(64));
    advance(WEBHOOK_SECRET_CACHE_MS - 1);
    await secrets.read({ tenantId: hanse, hookId });
    expect(sent).toHaveLength(1);
    expect((sent[0] as GetSecretValueCommand).input).toEqual({ SecretId: name });
    advance(2);
    await secrets.read({ tenantId: hanse, hookId });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBeInstanceOf(GetSecretValueCommand);
  });

  it('answers undefined for a missing secret and for one scheduled for deletion, and caches neither', async () => {
    const missing = setup(() => {
      throw new ResourceNotFoundException({ message: 'not found', $metadata: {} });
    });
    expect(await missing.secrets.read({ tenantId: hanse, hookId })).toBeUndefined();
    expect(await missing.secrets.read({ tenantId: hanse, hookId })).toBeUndefined();
    expect(missing.sent).toHaveLength(2);
    const deleting = setup(() => {
      throw new InvalidRequestException({ message: 'marked for deletion', $metadata: {} });
    });
    expect(await deleting.secrets.read({ tenantId: hanse, hookId })).toBeUndefined();
  });

  it('fails, rather than answering, when Secrets Manager cannot be read', async () => {
    const { secrets } = setup(() => {
      throw new Error('AccessDeniedException');
    });
    await expect(secrets.read({ tenantId: hanse, hookId })).rejects.toMatchObject({
      code: 'upstream_timeout',
    });
  });
});
