import {
  CreateSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  type SecretsManagerClient,
  type Tag,
  TagResourceCommand,
} from '@aws-sdk/client-secrets-manager';
import { PROJECT_TAG_VALUE, type StageConfig, TAG_KEYS } from '@bosun/contracts';
import type { z } from 'zod';
import { errorName } from '../../../scripts/lib/common.ts';
import { within } from './aws.ts';

/**
 * JSON secrets in Secrets Manager. The values are parsed on the way in and never printed or logged; only
 * secret names appear in the output.
 */

/** The project's tags, as the CDK app applies them to every resource (`infra/lib/shared.ts`). */
export function projectTags(config: StageConfig): Tag[] {
  return [
    { Key: TAG_KEYS.project, Value: PROJECT_TAG_VALUE },
    { Key: TAG_KEYS.stage, Value: config.stage },
    { Key: TAG_KEYS.owner, Value: config.ownerEmail },
    ...Object.entries(config.tags).map(([Key, Value]) => ({ Key, Value })),
  ];
}

/** The parsed value of a secret, or `undefined` when no such secret exists. */
export async function readJsonSecret<Schema extends z.ZodType>(
  client: SecretsManagerClient,
  secretId: string,
  schema: Schema,
): Promise<z.output<Schema> | undefined> {
  try {
    const response = await client.send(new GetSecretValueCommand({ SecretId: secretId }), {
      abortSignal: within(15_000),
    });
    if (response.SecretString === undefined) throw new Error(`Secret ${secretId} holds no text value.`);
    const parsed = schema.safeParse(JSON.parse(response.SecretString));
    if (!parsed.success) throw new Error(`Secret ${secretId} does not have the expected fields.`);
    return parsed.data;
  } catch (error) {
    if (errorName(error) === 'ResourceNotFoundException') return undefined;
    throw error;
  }
}

/** Like `readJsonSecret`, and a missing secret is an error that says how to create it. */
export async function requireJsonSecret<Schema extends z.ZodType>(
  client: SecretsManagerClient,
  secretId: string,
  schema: Schema,
  hint: string,
): Promise<z.output<Schema>> {
  const value = await readJsonSecret(client, secretId, schema);
  if (value === undefined) throw new Error(`Secret ${secretId} does not exist. ${hint}`);
  return value;
}

/** Creates the secret, or writes a new version of it, and makes sure it carries the project's tags. */
export async function writeJsonSecret(
  client: SecretsManagerClient,
  name: string,
  value: unknown,
  description: string,
  tags: Tag[],
): Promise<void> {
  const SecretString = JSON.stringify(value);
  try {
    await client.send(
      new CreateSecretCommand({ Name: name, SecretString, Description: description, Tags: tags }),
      {
        abortSignal: within(15_000),
      },
    );
  } catch (error) {
    if (errorName(error) !== 'ResourceExistsException') throw error;
    await client.send(new PutSecretValueCommand({ SecretId: name, SecretString }), {
      abortSignal: within(15_000),
    });
    await client.send(new TagResourceCommand({ SecretId: name, Tags: tags }), {
      abortSignal: within(15_000),
    });
  }
}
