import { join } from 'node:path';

/**
 * Whether AWS credentials could be found at all, decided from the environment and the presence of the shared
 * files, without a network call. The CLI asks this before it builds a client, so a run without credentials
 * stops with a clear message and calls nothing. It is a pre-check only: the SDK's credential chain still
 * decides, and a profile that turns out to be unusable is reported when the chain resolves.
 */

type Env = Readonly<Record<string, string | undefined>>;

const SET = (value: string | undefined): boolean => value !== undefined && value.trim() !== '';

export interface CredentialHint {
  readonly found: boolean;
  /** Where the chain would look first, for the message. */
  readonly source?: string;
}

export function findCredentialHint(
  env: Env,
  fileExists: (path: string) => boolean,
  homeDir: string | undefined,
): CredentialHint {
  if (SET(env.AWS_ACCESS_KEY_ID) && SET(env.AWS_SECRET_ACCESS_KEY))
    return { found: true, source: 'environment' };
  if (SET(env.AWS_WEB_IDENTITY_TOKEN_FILE) && SET(env.AWS_ROLE_ARN))
    return { found: true, source: 'web identity' };
  if (SET(env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI) || SET(env.AWS_CONTAINER_CREDENTIALS_FULL_URI)) {
    return { found: true, source: 'container' };
  }
  const files = [
    env.AWS_SHARED_CREDENTIALS_FILE,
    env.AWS_CONFIG_FILE,
    homeDir === undefined ? undefined : join(homeDir, '.aws', 'credentials'),
    homeDir === undefined ? undefined : join(homeDir, '.aws', 'config'),
  ].filter((path): path is string => SET(path));
  const file = files.find((path) => fileExists(path));
  if (file !== undefined)
    return { found: true, source: SET(env.AWS_PROFILE) ? `profile ${env.AWS_PROFILE}` : file };
  return { found: false };
}

export const NO_CREDENTIALS_MESSAGE = [
  'No AWS credentials found: the evaluation runs on the real models in Amazon Bedrock and has called nothing.',
  'Sign in (for example `aws sso login --profile <profile>` and `export AWS_PROFILE=<profile>`) and run it again.',
  'Bedrock model access for the stage models must be enabled in the account (`make doctor` checks it).',
].join('\n');
