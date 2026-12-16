import { GetSecretValueCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { PlatformError } from '@bosun/contracts';
import { type RegistrySecret, RegistrySecretSchema } from '../../db/pg.ts';

/** The registry's connection secret (the cell stack's generated user and password), read once at start. */
export async function readRegistrySecret(
  client: SecretsManagerClient,
  secretArn: string,
  signal?: AbortSignal,
): Promise<RegistrySecret> {
  const output = await client.send(
    new GetSecretValueCommand({ SecretId: secretArn }),
    signal === undefined ? {} : { abortSignal: signal },
  );
  if (output.SecretString === undefined)
    throw new PlatformError('internal', 'The registry secret has no value.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.SecretString);
  } catch {
    throw new PlatformError('internal', 'The registry secret is not JSON.');
  }
  // Only the parse result is reported on failure: the secret's content never reaches an error or a log.
  const secret = RegistrySecretSchema.safeParse(parsed);
  if (!secret.success)
    throw new PlatformError('internal', 'The registry secret lacks host, port, username or password.');
  return secret.data;
}
