import { fileURLToPath } from 'node:url';
import { PROJECT_TAG_VALUE, type StageConfig, TAG_KEYS } from '@bosun/contracts';
import { type Duration, Fn, RemovalPolicy, Tags, Validations } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct, IConstruct } from 'constructs';
import type { InfraSettings } from './config.ts';

/** Absolute path of the repository root. Lambda entry files and the lock file are resolved from it. */
export const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

export function repoPath(relative: string): string {
  return fileURLToPath(new URL(`../../${relative}`, import.meta.url));
}

/** What every stack receives: the validated stage configuration and the infra-only settings. */
export interface StageProps {
  readonly config: StageConfig;
  readonly settings: InfraSettings;
}

/** `project`, `env` and `owner` on everything under `scope`, plus the stage's own tags. */
export function applyStageTags(scope: IConstruct, config: StageConfig): void {
  const tags = Tags.of(scope);
  tags.add(TAG_KEYS.project, PROJECT_TAG_VALUE);
  tags.add(TAG_KEYS.stage, config.stage);
  tags.add(TAG_KEYS.owner, config.ownerEmail);
  for (const [key, value] of Object.entries(config.tags)) tags.add(key, value);
}

/**
 * Acknowledges one cdk-nag finding on one construct, with the reason it is accepted. Always called on the
 * narrowest construct that carries the finding, never on a stack. Every call is listed in
 * `docs/DECISIONS.md` by the report of this work package.
 */
export function acknowledge(scope: IConstruct, id: string, reason: string): void {
  Validations.of(scope).acknowledge({ id, reason });
}

export function removalPolicy(settings: InfraSettings): RemovalPolicy {
  return settings.retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
}

export function logRetention(settings: InfraSettings): logs.RetentionDays {
  const byDays = {
    7: logs.RetentionDays.ONE_WEEK,
    14: logs.RetentionDays.TWO_WEEKS,
    30: logs.RetentionDays.ONE_MONTH,
    90: logs.RetentionDays.THREE_MONTHS,
  } as const;
  return byDays[settings.logRetentionDays];
}

/** A log group with the stage's retention that goes away with its stack in `dev` and `demo`. */
export function logGroup(scope: Construct, id: string, name: string, settings: InfraSettings): logs.LogGroup {
  return new logs.LogGroup(scope, id, {
    logGroupName: name,
    retention: logRetention(settings),
    removalPolicy: removalPolicy(settings),
  });
}

/** Lets a role write to exactly one log group. Replaces the AWS managed basic-execution policy. */
export function allowLogging(role: iam.IRole, group: logs.ILogGroup): void {
  role.addToPrincipalPolicy(
    new iam.PolicyStatement({
      sid: 'WriteOwnLogs',
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [group.logGroupArn, `${group.logGroupArn}:log-stream:*`],
    }),
  );
}

export const LOG_STREAM_WILDCARD_REASON =
  'The wildcard covers only the log streams of the one log group this role writes to; stream names are generated at run time.';

export interface BosunFunctionProps {
  readonly functionName: string;
  /** Path of the entry file from the repository root. It must export `handler`. */
  readonly entry: string;
  readonly role: iam.IRole;
  readonly logGroup: logs.ILogGroup;
  readonly environment: Readonly<Record<string, string>>;
  readonly timeout: Duration;
  readonly memorySize: number;
  readonly description: string;
}

/**
 * A Lambda function bundled on this machine by esbuild: Node.js 24, ARM64, one ESM file.
 *
 * Docker is not available where this is built (D-016), so bundling never falls back to a container. The
 * AWS SDK is bundled instead of taken from the runtime, so the version that ran the tests is the version
 * that runs. `mainFields` and the `require` shim are needed because some dependencies ship CommonJS only:
 * without them an ESM bundle fails when it loads.
 */
export function bosunFunction(scope: Construct, id: string, props: BosunFunctionProps): NodejsFunction {
  return new NodejsFunction(scope, id, {
    functionName: props.functionName,
    description: props.description,
    entry: repoPath(props.entry),
    handler: 'handler',
    projectRoot: REPO_ROOT,
    depsLockFilePath: repoPath('package-lock.json'),
    runtime: lambda.Runtime.NODEJS_24_X,
    architecture: lambda.Architecture.ARM_64,
    role: props.role,
    logGroup: props.logGroup,
    environment: { ...props.environment },
    timeout: props.timeout,
    memorySize: props.memorySize,
    tracing: lambda.Tracing.ACTIVE,
    bundling: {
      forceDockerBundling: false,
      format: OutputFormat.ESM,
      target: 'node24',
      mainFields: ['module', 'main'],
      banner:
        "import { createRequire as __bosunCreateRequire } from 'node:module'; const require = __bosunCreateRequire(import.meta.url);",
      bundleAwsSDK: true,
      sourceMap: true,
      minify: false,
    },
  });
}

/** `xray:PutTraceSegments` and `PutTelemetryRecords` have no resource type, so AWS requires `*` here. */
export function allowTracing(role: iam.IRole): void {
  role.addToPrincipalPolicy(
    new iam.PolicyStatement({
      sid: 'WriteTraces',
      actions: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords'],
      resources: ['*'],
    }),
  );
}

export const XRAY_WILDCARD_REASON =
  'xray:PutTraceSegments and xray:PutTelemetryRecords do not support resource-level permissions; AWS requires Resource "*".';

export const NODE24_REASON =
  'Node.js 24 is the runtime the repository pins (.nvmrc) and tests on; moving to a newer runtime is a deliberate change, not a default.';

/** A private bucket: public access blocked, TLS only, encrypted, owner-enforced. */
export function privateBucket(
  scope: Construct,
  id: string,
  props: s3.BucketProps & { readonly bucketName: string },
  settings: InfraSettings,
): s3.Bucket {
  return new s3.Bucket(scope, id, {
    blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    enforceSSL: true,
    minimumTLSVersion: 1.2,
    encryption: s3.BucketEncryption.S3_MANAGED,
    objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
    removalPolicy: removalPolicy(settings),
    ...props,
  });
}

/**
 * Flow logs of rejected traffic for a VPC, kept with the stage's retention. Rejected traffic is what an
 * investigation needs first, and it keeps the volume, and so the cost, near zero in a quiet stage.
 */
export function addRejectFlowLogs(vpc: ec2.Vpc, name: string, settings: InfraSettings): void {
  const group = logGroup(vpc, 'FlowLogs', name, settings);
  vpc.addFlowLog('RejectedTraffic', {
    destination: ec2.FlowLogDestination.toCloudWatchLogs(group),
    trafficType: ec2.FlowLogTrafficType.REJECT,
  });
}

/**
 * The two Availability Zones every VPC uses: the first two of the Region, resolved by CloudFormation at
 * deployment. A stack with a fixed account would otherwise ask that account for its zones while it
 * synthesises, which needs credentials; and zone names written into a template differ per account.
 */
export function firstTwoAvailabilityZones(): string[] {
  return [Fn.select(0, Fn.getAzs()), Fn.select(1, Fn.getAzs())];
}

/**
 * The environment `infra/` sets on a component, typed from the input of the component's schema in
 * `@bosun/contracts`: a variable the schema requires is required here, and a name the schema does not know
 * is a compile error. Values are strings because that is what an environment holds.
 */
export type ComponentEnvironment<Input> = {
  [Key in keyof Input as undefined extends Input[Key] ? never : Key]: string;
} & {
  [Key in keyof Input as undefined extends Input[Key] ? Key : never]?: string;
};
