import { GetSecretValueCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, ParameterNotFound, type SSMClient } from '@aws-sdk/client-ssm';
import { PlatformError } from '@bosun/contracts';

/**
 * The host's two configuration reads, each a port the rest of the host depends on: the lane client's
 * credentials from Secrets Manager and the agent context ARN from SSM. Both are reads, so the clients' own
 * standard-mode retries (throttling, server faults) are safe; each call is bounded by a timeout on top of the
 * caller's signal.
 */

export const AWS_READ_TIMEOUT_MS = 5_000;

export type SecretStringReader = (signal: AbortSignal) => Promise<string>;
export type ParameterReader = (signal: AbortSignal) => Promise<string | undefined>;

export function createSecretStringReader(
  client: SecretsManagerClient,
  secretId: string,
  timeoutMs = AWS_READ_TIMEOUT_MS,
): SecretStringReader {
  return async (signal) => {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    let secret: string | undefined;
    try {
      const response = await client.send(new GetSecretValueCommand({ SecretId: secretId }), {
        abortSignal: bounded,
      });
      secret = response.SecretString;
    } catch (error) {
      throw awsReadFailure('Secrets Manager GetSecretValue', error, bounded);
    }
    if (secret === undefined || secret === '')
      throw new PlatformError('internal', 'The secret has no string value.');
    return secret;
  };
}

/** The parameter's value, or undefined while it does not exist (the deployer writes it after a graph build). */
export function createParameterReader(
  client: SSMClient,
  name: string,
  timeoutMs = AWS_READ_TIMEOUT_MS,
): ParameterReader {
  return async (signal) => {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    let value: string | undefined;
    try {
      const response = await client.send(new GetParameterCommand({ Name: name }), { abortSignal: bounded });
      value = response.Parameter?.Value;
    } catch (error) {
      if (error instanceof ParameterNotFound) return undefined;
      throw awsReadFailure('SSM GetParameter', error, bounded);
    }
    if (value === undefined || value === '')
      throw new PlatformError('internal', 'The parameter has no value.');
    return value;
  };
}

/**
 * Only the AWS error name is kept in the message and details: an AWS message can quote the request (a secret
 * or parameter name). The original stays as `cause`, which `PlatformError` never serialises.
 */
function awsReadFailure(operation: string, error: unknown, bounded: AbortSignal): PlatformError {
  const name = error instanceof Error ? error.name : 'unknown';
  const code = bounded.aborted ? 'upstream_timeout' : name.includes('Throttl') ? 'rate_limited' : 'internal';
  return new PlatformError(
    code,
    `${operation} failed (${bounded.aborted ? 'timed out or aborted' : name}).`,
    {
      details: { awsError: name },
      cause: error,
    },
  );
}
