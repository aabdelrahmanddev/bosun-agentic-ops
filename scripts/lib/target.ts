import {
  CloudFormationClient,
  DescribeStacksCommand,
  paginateListStackResources,
} from '@aws-sdk/client-cloudformation';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import type { AwsCredentialIdentityProvider } from '@aws-sdk/types';
import type { StageName } from '@bosun/contracts';
import {
  type LoadedStage,
  loadStage,
  PLACEHOLDER_OWNER_EMAIL,
  REGION,
  resolveStageName,
} from '../../infra/lib/config.ts';
import { errorName, INFRA_DIR, lastLines, run, runOrThrow, UsageError } from './common.ts';

/**
 * The stage a script works on and the credentials it works with.
 *
 * A stage has three account roles (`docs/DECISIONS.md` D-008: `dev` maps all three to one account). Each
 * role can have its own profile, `BOSUN_PROFILE_CELL`, `BOSUN_PROFILE_POOL` and `BOSUN_PROFILE_SANDBOX`;
 * without one the default credential chain is used. A script never reads, prints or stores a credential:
 * it hands a provider to the SDK and a profile name to the AWS CLI and the CDK CLI.
 */

export const ACCOUNT_ROLES = ['cell', 'pool', 'sandbox'] as const;
export type AccountRole = (typeof ACCOUNT_ROLES)[number];

export interface Identity {
  readonly account: string;
  /** ARN of the caller. An identifier, not a credential. */
  readonly arn: string;
}

export interface Target {
  readonly stage: StageName;
  readonly loaded: LoadedStage;
  readonly region: string;
  readonly profiles: Readonly<Record<AccountRole, string | undefined>>;
  readonly identities: Readonly<Record<AccountRole, Identity>>;
}

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === '' ? undefined : value.trim();

export function profileOf(role: AccountRole): string | undefined {
  return nonEmpty(process.env[`BOSUN_PROFILE_${role.toUpperCase()}`]);
}

export interface SdkConfig {
  readonly region: string;
  readonly credentials?: AwsCredentialIdentityProvider;
}

export function sdkConfig(region: string, profile: string | undefined): SdkConfig {
  return profile === undefined ? { region } : { region, credentials: fromNodeProviderChain({ profile }) };
}

export function configOf(target: Target, role: AccountRole): SdkConfig {
  return sdkConfig(target.region, target.profiles[role]);
}

/** Error names with which the SDK says that there are no credentials, or none that still work. */
const NO_CREDENTIALS = new Set([
  'CredentialsProviderError',
  'ExpiredToken',
  'ExpiredTokenException',
  'InvalidClientTokenId',
  'UnrecognizedClientException',
  'TokenProviderError',
]);

export function isMissingCredentials(error: unknown): boolean {
  return NO_CREDENTIALS.has(errorName(error));
}

export async function whoAmI(region: string, profile: string | undefined): Promise<Identity> {
  const sts = new STSClient(sdkConfig(region, profile));
  try {
    const identity = await sts.send(new GetCallerIdentityCommand({}));
    if (identity.Account === undefined || identity.Arn === undefined) {
      throw new Error('AWS STS returned no account id.');
    }
    return { account: identity.Account, arn: identity.Arn };
  } finally {
    sts.destroy();
  }
}

/**
 * The stage's configuration for the accounts the caller really has, or a refusal: a placeholder account, a
 * missing owner address, or credentials that belong to another account than the one configured.
 * Makes no call, so that the refusals can be tested.
 */
export function loadDeployableStage(
  stage: StageName,
  environment: Readonly<Record<string, string | undefined>>,
  identities: Readonly<Record<AccountRole, Identity>>,
  options: { readonly ownerEmailOptional?: boolean } = {},
): LoadedStage {
  // The same rule as `infra/lib/config.ts`: the variable of the role, then the account of the credentials.
  const env: Record<string, string | undefined> = { ...environment };
  for (const role of ACCOUNT_ROLES) {
    const variable = `BOSUN_ACCOUNT_${role.toUpperCase()}`;
    env[variable] = nonEmpty(env[variable]) ?? nonEmpty(env.CDK_DEFAULT_ACCOUNT) ?? identities[role].account;
  }
  if (options.ownerEmailOptional === true && nonEmpty(env.BOSUN_OWNER_EMAIL) === undefined) {
    env.BOSUN_OWNER_EMAIL = PLACEHOLDER_OWNER_EMAIL;
  }
  const loaded = loadStage(stage, env);
  if (loaded.synthOnly.length > 0) {
    throw new UsageError(
      [
        `Stage ${stage} can be synthesised and not deployed:`,
        ...loaded.synthOnly.map((reason) => `  - ${reason}`),
      ].join('\n'),
      2,
    );
  }
  for (const role of ACCOUNT_ROLES) {
    const configured = loaded.config.accounts[role];
    if (configured !== identities[role].account) {
      throw new UsageError(
        `The ${role} account of stage ${stage} is ${configured}, and the credentials for it belong to account ${identities[role].account}. Set BOSUN_PROFILE_${role.toUpperCase()} to a profile of account ${configured}.`,
        2,
      );
    }
  }
  return loaded;
}

export const NO_CREDENTIALS_MESSAGE =
  'No AWS credentials were found (or they have expired). Nothing was sent to AWS. Sign in, or set AWS_PROFILE or BOSUN_PROFILE_CELL, BOSUN_PROFILE_POOL and BOSUN_PROFILE_SANDBOX, and run this again.';

/**
 * Resolves the stage, asks AWS who the caller is in each account role, and refuses anything that is not a
 * deployable configuration: a placeholder account, a missing owner address, or credentials that belong to
 * another account than the one the stage is configured for.
 */
export async function resolveTarget(
  stageArgument: string | undefined,
  options: { readonly ownerEmailOptional?: boolean } = {},
): Promise<Target> {
  const stage = resolveStageName(stageArgument);
  const region = REGION;

  const profiles = Object.fromEntries(ACCOUNT_ROLES.map((role) => [role, profileOf(role)])) as Record<
    AccountRole,
    string | undefined
  >;
  const byProfile = new Map<string, Identity>();
  const identities = {} as Record<AccountRole, Identity>;
  for (const role of ACCOUNT_ROLES) {
    const key = profiles[role] ?? '';
    let identity = byProfile.get(key);
    if (identity === undefined) {
      try {
        identity = await whoAmI(region, profiles[role]);
      } catch (error) {
        if (isMissingCredentials(error)) throw new UsageError(NO_CREDENTIALS_MESSAGE, 2);
        throw error;
      }
      byProfile.set(key, identity);
    }
    identities[role] = identity;
  }

  const loaded = loadDeployableStage(stage, process.env, identities, options);
  return { stage, loaded, region, profiles, identities };
}

/** The environment that makes the CDK app resolve the same stage and accounts as this script did. */
export function stageEnvironment(target: Target): Record<string, string> {
  const { accounts, ownerEmail } = target.loaded.config;
  return {
    BOSUN_STAGE: target.stage,
    BOSUN_ACCOUNT_CELL: accounts.cell,
    BOSUN_ACCOUNT_POOL: accounts.pool,
    BOSUN_ACCOUNT_SANDBOX: accounts.sandbox,
    BOSUN_OWNER_EMAIL: ownerEmail,
  };
}

// --- AWS CLI and CDK CLI ---------------------------------------------------------------------------------

const profileArguments = (profile: string | undefined) =>
  profile === undefined ? [] : ['--profile', profile];

/**
 * Calls the AWS CLI and returns its JSON output. Used only for the services whose SDK client is not
 * installed in this repository (CodeBuild, ECR, ECS, CloudFront, Systems Manager, the Bedrock control plane).
 */
export async function awsCli(target: Target, role: AccountRole, args: readonly string[]): Promise<unknown> {
  const result = await runOrThrow('aws', [
    ...args,
    '--region',
    target.region,
    '--output',
    'json',
    '--no-cli-pager',
    ...profileArguments(target.profiles[role]),
  ]);
  const text = result.stdout.trim();
  return text === '' ? undefined : (JSON.parse(text) as unknown);
}

/** Like `awsCli`, and an error whose text contains `absentMarker` means "it does not exist": `undefined`. */
export async function awsCliOrAbsent(
  target: Target,
  role: AccountRole,
  args: readonly string[],
  absentMarker: string,
): Promise<unknown> {
  const result = await run('aws', [
    ...args,
    '--region',
    target.region,
    '--output',
    'json',
    '--no-cli-pager',
    ...profileArguments(target.profiles[role]),
  ]);
  if (result.code === 0) {
    const text = result.stdout.trim();
    return text === '' ? {} : (JSON.parse(text) as unknown);
  }
  if (result.stderr.includes(absentMarker)) return undefined;
  throw new Error(`aws ${args.slice(0, 2).join(' ')} failed: ${lastLines(result.stderr, 6)}`);
}

/**
 * Runs `cdk deploy` or `cdk destroy` for exactly one stack. Every known deploy input is passed each time,
 * because every run synthesises the whole app.
 */
export async function cdk(
  target: Target,
  role: AccountRole,
  command: 'deploy' | 'destroy',
  stack: string,
  context: Readonly<Record<string, string>> = {},
): Promise<number> {
  const args = [
    'cdk',
    command,
    stack,
    '--exclusively',
    ...(command === 'deploy' ? ['--require-approval', 'never'] : ['--force']),
    '-c',
    `stage=${target.stage}`,
    ...Object.entries(context).flatMap(([key, value]) => ['-c', `${key}=${value}`]),
    ...profileArguments(target.profiles[role]),
  ];
  const result = await run('npx', args, { cwd: INFRA_DIR, env: stageEnvironment(target), inherit: true });
  return result.code;
}

// --- CloudFormation --------------------------------------------------------------------------------------

export interface StackState {
  readonly status: string;
  /** Output values by key. A key is the id of the `CfnOutput` without its punctuation (`outputKey`). */
  readonly outputs: Readonly<Record<string, string>>;
}

/** `GatewayUrl-test` is the output `GatewayUrltest`: a logical id holds letters and digits only. */
export function outputKey(id: string): string {
  return id.replace(/[^A-Za-z0-9]/g, '');
}

/** The stack's status and outputs, or `undefined` if no such stack exists. */
export async function describeStack(
  target: Target,
  role: AccountRole,
  stack: string,
): Promise<StackState | undefined> {
  const cloudFormation = new CloudFormationClient(configOf(target, role));
  try {
    const response = await cloudFormation.send(new DescribeStacksCommand({ StackName: stack }));
    const found = response.Stacks?.[0];
    if (found?.StackStatus === undefined) return undefined;
    const outputs: Record<string, string> = {};
    for (const output of found.Outputs ?? []) {
      if (output.OutputKey !== undefined && output.OutputValue !== undefined) {
        outputs[output.OutputKey] = output.OutputValue;
      }
    }
    return { status: found.StackStatus, outputs };
  } catch (error) {
    if (errorName(error) === 'ValidationError') return undefined;
    throw error;
  } finally {
    cloudFormation.destroy();
  }
}

/** The outputs of a stack that must exist and be complete. */
export async function requireOutputs(
  target: Target,
  role: AccountRole,
  stack: string,
): Promise<StackState['outputs']> {
  const state = await describeStack(target, role, stack);
  if (state === undefined) throw new UsageError(`Stack ${stack} does not exist yet.`, 1);
  if (!/^(CREATE|UPDATE|UPDATE_ROLLBACK)_COMPLETE$/.test(state.status)) {
    throw new UsageError(`Stack ${stack} is in status ${state.status}.`, 1);
  }
  return state.outputs;
}

export function output(outputs: StackState['outputs'], id: string, stack: string): string {
  const value = outputs[outputKey(id)];
  if (value === undefined) throw new Error(`Stack ${stack} has no output ${outputKey(id)}.`);
  return value;
}

export interface StackResource {
  readonly logicalId: string;
  readonly physicalId: string;
  readonly type: string;
  readonly status: string;
}

/** Every resource of a stack; empty if the stack does not exist. */
export async function stackResources(
  target: Target,
  role: AccountRole,
  stack: string,
): Promise<StackResource[]> {
  const cloudFormation = new CloudFormationClient(configOf(target, role));
  const resources: StackResource[] = [];
  try {
    for await (const page of paginateListStackResources({ client: cloudFormation }, { StackName: stack })) {
      for (const summary of page.StackResourceSummaries ?? []) {
        resources.push({
          logicalId: summary.LogicalResourceId ?? '',
          physicalId: summary.PhysicalResourceId ?? '',
          type: summary.ResourceType ?? '',
          status: summary.ResourceStatus ?? '',
        });
      }
    }
    return resources;
  } catch (error) {
    if (errorName(error) === 'ValidationError') return [];
    throw error;
  } finally {
    cloudFormation.destroy();
  }
}

/** The account role each stack of a stage is deployed to, by stack id. */
export function roleOfStack(stack: string): AccountRole {
  if (/-(Pool|Tenant-.+)$/.test(stack)) return 'pool';
  if (stack.endsWith('-Sandbox')) return 'sandbox';
  return 'cell';
}
