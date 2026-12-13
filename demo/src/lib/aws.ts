import { stackId } from '../../../infra/lib/names.ts';
import { UsageError } from '../../../scripts/lib/common.ts';
import {
  type AccountRole,
  configOf,
  output,
  requireOutputs,
  resolveTarget,
  type SdkConfig,
  type Target,
} from '../../../scripts/lib/target.ts';

/**
 * The stage the demo commands work on, and every address they need, read from the stacks' outputs. Nothing
 * here is hard-coded: no URL, no account id, no pool id. The stage is `BOSUN_STAGE` (default `dev`), and the
 * credentials are the operator's, per account role, exactly as `make deploy` uses them (`scripts/lib`).
 */

export interface Addresses {
  /** The platform's origin: CloudFront in front of the API and the web app. */
  readonly platformUrl: string;
  readonly userPoolId: string;
  readonly webClientId: string;
  /** For the control plane's one-off seed task. */
  readonly cluster: string;
  readonly taskDefinitionArn: string;
  readonly serviceSubnetIds: string;
  readonly serviceSecurityGroupId: string;
  /** The pool account's data bucket: context documents live under each tenant environment's prefix. */
  readonly dataBucket: string;
  readonly sandboxApiUrl: string;
  readonly sandboxTokenEndpoint: string;
  readonly sandboxAdminSecretArn: string;
}

export interface DemoEnvironment {
  readonly target: Target;
  readonly addresses: Addresses;
  /** SDK configuration for one account role. */
  config(role: AccountRole): SdkConfig;
}

/**
 * Resolves the stage and the caller in every account role. Without credentials this throws the scripts'
 * usage error with exit code 2 and has sent nothing but the identity check.
 */
export async function resolveDemoEnvironment(
  options: { readonly ownerEmailRequired?: boolean } = {},
): Promise<DemoEnvironment> {
  const target = await resolveTarget(undefined, { ownerEmailOptional: options.ownerEmailRequired !== true });
  const stage = target.stage;
  const cellStack = stackId(stage, 'Cell');
  const webStack = stackId(stage, 'Web');
  const poolStack = stackId(stage, 'Pool');
  const sandboxStack = stackId(stage, 'Sandbox');
  const [cell, web, pool, sandbox] = await Promise.all([
    requireOutputs(target, 'cell', cellStack),
    requireOutputs(target, 'cell', webStack),
    requireOutputs(target, 'pool', poolStack),
    requireOutputs(target, 'sandbox', sandboxStack),
  ]);
  const addresses: Addresses = {
    platformUrl: output(web, 'WebOrigin', webStack).replace(/\/$/, ''),
    userPoolId: output(cell, 'UserPoolId', cellStack),
    webClientId: output(cell, 'WebClientId', cellStack),
    cluster: output(cell, 'ClusterName', cellStack),
    taskDefinitionArn: output(cell, 'TaskDefinitionArn', cellStack),
    serviceSubnetIds: output(cell, 'ServiceSubnetIds', cellStack),
    serviceSecurityGroupId: output(cell, 'ServiceSecurityGroupId', cellStack),
    dataBucket: output(pool, 'DataBucketName', poolStack),
    sandboxApiUrl: output(sandbox, 'ApiUrl', sandboxStack).replace(/\/$/, ''),
    sandboxTokenEndpoint: output(sandbox, 'TokenEndpoint', sandboxStack),
    sandboxAdminSecretArn: output(sandbox, 'AdminClientSecretArn', sandboxStack),
  };
  return { target, addresses, config: (role) => configOf(target, role) };
}

/** A deadline for one AWS SDK call: `client.send(command, { abortSignal: within(15_000) })`. */
export function within(milliseconds: number): AbortSignal {
  return AbortSignal.timeout(milliseconds);
}

/** The tenant's sandbox dataset must be the one the sandbox's admin client may reset and arm faults on. */
export function requireAdminDataset(environment: DemoEnvironment, tenant: string): string {
  const { settings } = environment.target.loaded;
  const dataset = settings.tmsDatasetByTenant[tenant];
  if (dataset === undefined || dataset !== settings.tmsAdminDataset) {
    throw new UsageError(
      `The sandbox admin client is bound to dataset "${settings.tmsAdminDataset}", and tenant ${tenant} uses "${dataset ?? 'none'}". The demo can only reset and arm faults on the admin client's dataset.`,
      2,
    );
  }
  return dataset;
}
