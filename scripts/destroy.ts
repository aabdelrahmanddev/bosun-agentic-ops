import {
  BedrockAgentCoreControlClient,
  DeletePolicyCommand,
  ListPoliciesCommand,
  ListPolicyEnginesCommand,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { CloudFormationClient, DeleteStackCommand } from '@aws-sdk/client-cloudformation';
import {
  CloudWatchLogsClient,
  DeleteLogGroupCommand,
  paginateDescribeLogGroups,
} from '@aws-sdk/client-cloudwatch-logs';
import {
  ContextClient,
  DeleteAgentContextCommand,
  ListAgentContextsCommand,
  ListTagsForResourceCommand as ListContextTagsCommand,
} from '@aws-sdk/client-context';
import {
  DeleteBucketCommand,
  DeleteObjectsCommand,
  ListBucketsCommand,
  ListObjectVersionsCommand,
  PutBucketLifecycleConfigurationCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  DeleteSecretCommand,
  paginateListSecrets,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import {
  DeleteStateMachineCommand,
  ListTagsForResourceCommand as ListStateMachineTagsCommand,
  paginateListStateMachines,
  SFNClient,
} from '@aws-sdk/client-sfn';
import { PROJECT_TAG_VALUE, resourcePrefix, TAG_KEYS } from '@bosun/contracts';
import { z } from 'zod';
import { stackOrder } from '../infra/lib/names.ts';
import {
  Arguments,
  confirmByTyping,
  describeError,
  errorName,
  main,
  sleep,
  step,
  table,
  UsageError,
} from './lib/common.ts';
import {
  ACCOUNT_ROLES,
  type AccountRole,
  awsCli,
  cdk,
  configOf,
  describeStack,
  resolveTarget,
  roleOfStack,
  type StackResource,
  stackResources,
  type Target,
} from './lib/target.ts';

/**
 * `make destroy`: removes everything this project created in one stage, with one command.
 *
 * 1. What the control plane created at run time and CloudFormation does not know: state machines, Agent
 *    Contexts, policies added to the tenants' policy engines, and secrets created at run time (webhook signing
 *    secrets, the demo's users and its copy of the webhook secret). They are found by the stage's name prefix
 *    AND the `project` and `env` tags, never by anything else; a resource with the prefix and without the
 *    tags is reported and left alone.
 * 2. The stacks, in reverse order of deployment. Before a stack goes, its buckets are emptied, every object
 *    version and delete marker included.
 * 3. What stacks leave behind by design: SSM parameters under the stage's path, log groups under the
 *    stage's prefixes, buckets named after the stage.
 *
 * The data and audit bucket has Object Lock in compliance mode. Nobody can delete a locked version before
 * its retention ends (one day in `dev` and `demo`), so that bucket is reported as "scheduled": it gets an
 * expiry rule, its stack is deleted without it, and a later run of this script removes the empty bucket.
 *
 * It needs `--yes` or the typed confirmation of stage and account. The CDK bootstrap stack is not touched.
 * Exit code: 0 everything gone or scheduled, 1 something failed or was left, 2 refused.
 */

type Result = 'deleted' | 'absent' | 'scheduled' | 'left' | 'FAILED';

interface Line {
  readonly kind: string;
  readonly name: string;
  readonly result: Result;
  readonly detail: string;
}

const report: Line[] = [];
const record = (kind: string, name: string, result: Result, detail = '') => {
  report.push({ kind, name, result, detail });
  console.log(`  ${result.padEnd(9)} ${kind} ${name}${detail === '' ? '' : ` (${detail})`}`);
};

/** A run-time resource is this stage's only if it carries both tags the deployer sets. */
function taggedForStage(target: Target, tags: Readonly<Record<string, string | undefined>>): boolean {
  return tags[TAG_KEYS.project] === PROJECT_TAG_VALUE && tags[TAG_KEYS.stage] === target.stage;
}

const NOT_TAGGED = `has the name prefix and not the tags ${TAG_KEYS.project}=${PROJECT_TAG_VALUE}, ${TAG_KEYS.stage}=<stage>`;

// --- Run-time resources ----------------------------------------------------------------------------------

/**
 * Secrets created at run time in the cell account, which no stack owns: webhook signing secrets of the control plane
 * (`bosun/<stage>/<tenant>/webhooks/<hook>`, D-028) and those the demo tooling writes (`bosun/<stage>/demo/...`). A
 * secret a stack owns carries CloudFormation's stack tag and goes with its stack, so it is skipped here. Deleted
 * without a recovery window: everything they were for is deleted too.
 */
async function deleteRunTimeSecrets(target: Target): Promise<void> {
  const secrets = new SecretsManagerClient(configOf(target, 'cell'));
  const prefix = `bosun/${target.stage}/`;
  try {
    for await (const page of paginateListSecrets(
      { client: secrets },
      { Filters: [{ Key: 'name', Values: [prefix] }] },
    )) {
      for (const secret of page.SecretList ?? []) {
        const { Name: name, ARN: arn } = secret;
        if (name === undefined || arn === undefined || !name.startsWith(prefix)) continue;
        const tags = Object.fromEntries((secret.Tags ?? []).map((tag) => [tag.Key ?? '', tag.Value]));
        if (tags['aws:cloudformation:stack-name'] !== undefined) continue;
        if (!taggedForStage(target, tags)) {
          record('secret', name, 'left', NOT_TAGGED);
          continue;
        }
        try {
          await secrets.send(new DeleteSecretCommand({ SecretId: arn, ForceDeleteWithoutRecovery: true }));
          record('secret', name, 'deleted');
        } catch (error) {
          record('secret', name, 'FAILED', describeError(error));
        }
      }
    }
  } finally {
    secrets.destroy();
  }
}

async function deleteStateMachines(target: Target): Promise<void> {
  const sfn = new SFNClient(configOf(target, 'pool'));
  const prefix = `${resourcePrefix(target.stage)}-`;
  try {
    for await (const page of paginateListStateMachines({ client: sfn }, {})) {
      for (const machine of page.stateMachines ?? []) {
        const { name, stateMachineArn } = machine;
        if (name === undefined || stateMachineArn === undefined || !name.startsWith(prefix)) continue;
        try {
          const listed = await sfn.send(new ListStateMachineTagsCommand({ resourceArn: stateMachineArn }));
          const tags = Object.fromEntries((listed.tags ?? []).map((tag) => [tag.key ?? '', tag.value]));
          if (!taggedForStage(target, tags)) {
            record('state machine', name, 'left', NOT_TAGGED);
            continue;
          }
          await sfn.send(new DeleteStateMachineCommand({ stateMachineArn }));
          record('state machine', name, 'deleted');
        } catch (error) {
          record('state machine', name, 'FAILED', describeError(error));
        }
      }
    }
  } finally {
    sfn.destroy();
  }
}

async function deleteAgentContexts(target: Target): Promise<void> {
  const context = new ContextClient(configOf(target, 'pool'));
  const prefix = `${resourcePrefix(target.stage)}-`;
  try {
    let nextToken: string | undefined;
    do {
      const page = await context.send(
        new ListAgentContextsCommand(nextToken === undefined ? {} : { nextToken }),
      );
      for (const item of page.items ?? []) {
        const { id, arn, name } = item;
        if (id === undefined || name === undefined || !name.startsWith(prefix)) continue;
        try {
          const tags =
            arn === undefined
              ? {}
              : ((await context.send(new ListContextTagsCommand({ resourceArn: arn }))).tags ?? {});
          if (!taggedForStage(target, tags)) {
            record('Agent Context', name, 'left', NOT_TAGGED);
            continue;
          }
          await context.send(new DeleteAgentContextCommand({ agentContextId: id }));
          record('Agent Context', name, 'deleted');
        } catch (error) {
          record('Agent Context', name, 'FAILED', describeError(error));
        }
      }
      nextToken = page.nextToken;
    } while (nextToken !== undefined);
  } finally {
    context.destroy();
  }
}

/**
 * Policies the control plane added to a tenant's policy engine when a workflow was activated (variants).
 * CloudFormation created the engine and the pack's policies; it cannot delete an engine that still holds
 * policies it does not know. Only engines named after this stage are looked at.
 */
async function deleteRuntimePolicies(target: Target, tenantStacks: readonly string[]): Promise<void> {
  const managed: string[] = [];
  for (const stack of tenantStacks) {
    for (const resource of await stackResources(target, 'pool', stack)) {
      if (resource.type === 'AWS::BedrockAgentCore::Policy') managed.push(resource.physicalId);
    }
  }
  const isManaged = (policyId: string) => managed.some((physicalId) => physicalId.includes(policyId));

  const agentCore = new BedrockAgentCoreControlClient(configOf(target, 'pool'));
  const prefix = `${resourcePrefix(target.stage).replaceAll('-', '_')}_`;
  try {
    let engineToken: string | undefined;
    do {
      const engines = await agentCore.send(
        new ListPolicyEnginesCommand(engineToken === undefined ? {} : { nextToken: engineToken }),
      );
      for (const engine of engines.policyEngines ?? []) {
        const { policyEngineId, name: engineName } = engine;
        if (policyEngineId === undefined || engineName === undefined || !engineName.startsWith(prefix)) {
          continue;
        }
        let policyToken: string | undefined;
        do {
          const policies = await agentCore.send(
            new ListPoliciesCommand({
              policyEngineId,
              ...(policyToken === undefined ? {} : { nextToken: policyToken }),
            }),
          );
          for (const policy of policies.policies ?? []) {
            if (policy.policyId === undefined || isManaged(policy.policyId)) continue;
            const label = `${engineName}/${policy.name ?? policy.policyId}`;
            try {
              await agentCore.send(new DeletePolicyCommand({ policyEngineId, policyId: policy.policyId }));
              record('policy', label, 'deleted');
            } catch (error) {
              record('policy', label, 'FAILED', describeError(error));
            }
          }
          policyToken = policies.nextToken;
        } while (policyToken !== undefined);
      }
      engineToken = engines.nextToken;
    } while (engineToken !== undefined);
  } finally {
    agentCore.destroy();
  }
}

// --- Buckets ---------------------------------------------------------------------------------------------

type Emptied = { readonly state: 'absent' } | { readonly state: 'present'; deleted: number; locked: number };

/** Deletes every version and delete marker. Versions under Object Lock stay and are counted. */
async function emptyBucket(s3: S3Client, bucket: string): Promise<Emptied> {
  const emptied = { state: 'present' as const, deleted: 0, locked: 0 };
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  try {
    do {
      const page = await s3.send(
        new ListObjectVersionsCommand({
          Bucket: bucket,
          ...(keyMarker === undefined ? {} : { KeyMarker: keyMarker }),
          ...(versionIdMarker === undefined ? {} : { VersionIdMarker: versionIdMarker }),
        }),
      );
      const objects = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])].flatMap((item) =>
        item.Key === undefined
          ? []
          : [{ Key: item.Key, ...(item.VersionId === undefined ? {} : { VersionId: item.VersionId }) }],
      );
      if (objects.length > 0) {
        const response = await s3.send(
          new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects, Quiet: true } }),
        );
        const errors = response.Errors ?? [];
        const other = errors.find((error) => error.Code !== 'AccessDenied');
        if (other !== undefined) {
          throw new Error(`${other.Code ?? 'error'} on an object of ${bucket}: ${other.Message ?? ''}`);
        }
        emptied.locked += errors.length;
        emptied.deleted += objects.length - errors.length;
      }
      keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
      versionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
    } while (keyMarker !== undefined);
    return emptied;
  } catch (error) {
    if (errorName(error) === 'NoSuchBucket') return { state: 'absent' };
    throw error;
  }
}

/** Lets a bucket with locked versions empty itself once their retention has ended. */
async function scheduleExpiry(s3: S3Client, bucket: string): Promise<void> {
  await s3.send(
    new PutBucketLifecycleConfigurationCommand({
      Bucket: bucket,
      LifecycleConfiguration: {
        Rules: [
          {
            ID: 'bosun-destroy-expire',
            Status: 'Enabled',
            Filter: { Prefix: '' },
            Expiration: { Days: 1 },
            NoncurrentVersionExpiration: { NoncurrentDays: 1 },
            AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
          },
          {
            ID: 'bosun-destroy-delete-markers',
            Status: 'Enabled',
            Filter: { Prefix: '' },
            Expiration: { ExpiredObjectDeleteMarker: true },
          },
        ],
      },
    }),
  );
}

function scheduledDetail(target: Target, locked: number): string {
  const days = target.loaded.settings.auditRetentionDays;
  return `${locked} object version(s) under Object Lock, each for ${days} day(s) after it was written; an expiry rule empties the bucket afterwards, within about three days. Run make destroy again then to delete the bucket`;
}

// --- Stacks ----------------------------------------------------------------------------------------------

async function waitUntilGone(target: Target, role: AccountRole, stack: string): Promise<string | undefined> {
  const deadline = Date.now() + 40 * 60_000;
  while (Date.now() < deadline) {
    const state = await describeStack(target, role, stack);
    if (state === undefined || state.status === 'DELETE_COMPLETE') return undefined;
    if (state.status !== 'DELETE_IN_PROGRESS') return state.status;
    await sleep(10_000);
  }
  return 'DELETE_IN_PROGRESS after 40 minutes';
}

async function destroyStack(target: Target, stack: string): Promise<void> {
  const role = roleOfStack(stack);
  if ((await describeStack(target, role, stack)) === undefined) {
    record('stack', stack, 'absent');
    return;
  }
  step(`cdk destroy ${stack}`);
  const buckets = (await stackResources(target, role, stack)).filter(
    (resource) => resource.type === 'AWS::S3::Bucket' && resource.physicalId !== '',
  );
  const s3 = new S3Client(configOf(target, role));
  const cloudFormation = new CloudFormationClient(configOf(target, role));
  try {
    const locked = new Map<string, number>();
    const emptyAll = async () => {
      for (const bucket of buckets) {
        const emptied = await emptyBucket(s3, bucket.physicalId);
        if (emptied.state === 'present' && emptied.locked > 0) locked.set(bucket.logicalId, emptied.locked);
      }
    };

    const failedResources = async () =>
      (await stackResources(target, role, stack)).filter((resource) => resource.status === 'DELETE_FAILED');
    const onlyLockedBuckets = (failed: readonly StackResource[]) =>
      failed.length > 0 && failed.every((resource) => locked.has(resource.logicalId));

    // Twice at most: a log bucket can receive a last delivery between being emptied and being deleted, and
    // a policy engine can still be busy deleting its policies.
    let failed: StackResource[] = [];
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await emptyAll();
      await cdk(target, role, 'destroy', stack);
      if ((await describeStack(target, role, stack)) === undefined) {
        record('stack', stack, 'deleted');
        return;
      }
      failed = await failedResources();
      if (onlyLockedBuckets(failed)) break;
    }
    if (!onlyLockedBuckets(failed)) {
      record(
        'stack',
        stack,
        'FAILED',
        `could not delete: ${failed.map((resource) => resource.logicalId).join(', ') || 'see the events of the stack'}`,
      );
      return;
    }
    for (const resource of failed) {
      await scheduleExpiry(s3, resource.physicalId);
      record(
        'bucket',
        resource.physicalId,
        'scheduled',
        scheduledDetail(target, locked.get(resource.logicalId) ?? 0),
      );
    }
    await cloudFormation.send(
      new DeleteStackCommand({
        StackName: stack,
        RetainResources: failed.map((resource) => resource.logicalId),
      }),
    );
    const stuck = await waitUntilGone(target, role, stack);
    record(
      'stack',
      stack,
      stuck === undefined ? 'deleted' : 'FAILED',
      stuck ?? 'without the scheduled bucket',
    );
  } catch (error) {
    record('stack', stack, 'FAILED', describeError(error));
  } finally {
    s3.destroy();
    cloudFormation.destroy();
  }
}

// --- What stacks leave behind ----------------------------------------------------------------------------

/** One role per distinct account, so that nothing is swept twice where a stage has one account. */
function distinctAccounts(target: Target): AccountRole[] {
  const seen = new Set<string>();
  return ACCOUNT_ROLES.filter((role) => {
    const account = target.loaded.config.accounts[role];
    if (seen.has(account)) return false;
    seen.add(account);
    return true;
  });
}

async function sweepBuckets(target: Target, role: AccountRole): Promise<void> {
  const account = target.loaded.config.accounts[role];
  const prefix = `${resourcePrefix(target.stage)}-`;
  const suffix = `-${account}-${target.region}`;
  const s3 = new S3Client(configOf(target, role));
  try {
    const listed = await s3.send(new ListBucketsCommand({}));
    for (const bucket of listed.Buckets ?? []) {
      const name = bucket.Name;
      if (name === undefined || !name.startsWith(prefix) || !name.endsWith(suffix)) continue;
      if (report.some((line) => line.kind === 'bucket' && line.name === name)) continue;
      try {
        const emptied = await emptyBucket(s3, name);
        if (emptied.state === 'absent') continue;
        if (emptied.locked > 0) {
          await scheduleExpiry(s3, name);
          record('bucket', name, 'scheduled', scheduledDetail(target, emptied.locked));
          continue;
        }
        await s3.send(new DeleteBucketCommand({ Bucket: name }));
        record('bucket', name, 'deleted');
      } catch (error) {
        record('bucket', name, 'FAILED', describeError(error));
      }
    }
  } finally {
    s3.destroy();
  }
}

async function sweepLogGroups(target: Target, role: AccountRole): Promise<void> {
  const stage = target.stage;
  const hyphenated = resourcePrefix(stage);
  const prefixes = [
    `/bosun/${stage}/`,
    `/aws/lambda/${hyphenated}-`,
    // Functions the CDK adds to a stack for its own custom resources are named after the stack.
    `/aws/lambda/Bosun-${stage}-`,
    `/aws/codebuild/${hyphenated}-`,
    // AgentCore Runtime writes to a group named after the runtime's id, which starts with its name.
    `/aws/bedrock-agentcore/runtimes/${hyphenated.replaceAll('-', '_')}_`,
  ];
  const logs = new CloudWatchLogsClient(configOf(target, role));
  try {
    for (const logGroupNamePrefix of prefixes) {
      for await (const page of paginateDescribeLogGroups({ client: logs }, { logGroupNamePrefix })) {
        for (const group of page.logGroups ?? []) {
          if (group.logGroupName === undefined) continue;
          try {
            await logs.send(new DeleteLogGroupCommand({ logGroupName: group.logGroupName }));
            record('log group', group.logGroupName, 'deleted');
          } catch (error) {
            record('log group', group.logGroupName, 'FAILED', describeError(error));
          }
        }
      }
    }
  } finally {
    logs.destroy();
  }
}

/** Parameters the control plane wrote per tenant environment (the Agent Context ARN). No SDK client: AWS CLI. */
async function sweepParameters(target: Target): Promise<void> {
  const path = `/bosun/${target.stage}/`;
  try {
    const listed = await awsCli(target, 'pool', [
      'ssm',
      'get-parameters-by-path',
      '--path',
      path,
      '--recursive',
      '--query',
      'Parameters[].Name',
    ]);
    const names = z.array(z.string().startsWith(path)).parse(listed ?? []);
    for (let index = 0; index < names.length; index += 10) {
      const batch = names.slice(index, index + 10);
      await awsCli(target, 'pool', ['ssm', 'delete-parameters', '--names', ...batch]);
      for (const name of batch) record('parameter', name, 'deleted');
    }
  } catch (error) {
    record('parameter', `${path}*`, 'FAILED', describeError(error));
  }
}

// --- Main ------------------------------------------------------------------------------------------------

main(async () => {
  const args = new Arguments();
  const stageArgument = args.option('stage');
  const yes = args.flag('yes');
  args.done();

  // Destroying sends no mail, so a missing owner address is no reason to refuse.
  const target = await resolveTarget(stageArgument, { ownerEmailOptional: true });
  const { config } = target.loaded;
  const stage = target.stage;
  const accounts = ACCOUNT_ROLES.map((role) => `${role} ${config.accounts[role]}`).join(', ');
  console.log(`DESTROY Bosun stage "${stage}" in ${target.region}: ${accounts}.`);
  console.log(
    'Every stack of the stage, its data, its users, its audit records and what the control plane created at run time will be deleted. This cannot be undone.',
  );
  const phrase = `${stage} ${config.accounts.cell}`;
  if (!yes && !(await confirmByTyping('Destroy it?', phrase))) {
    throw new UsageError('Not confirmed. Nothing was deleted. Use --yes to destroy without the question.', 2);
  }

  const stacks = stackOrder(
    stage,
    config.tenants.map((tenant) => tenant.id),
  );
  const tenantStacks = stacks.filter((stack) => roleOfStack(stack) === 'pool' && stack.includes('-Tenant-'));

  step('Resources created at run time');
  const runtimeSteps: readonly (readonly [string, () => Promise<void>])[] = [
    ['state machines', () => deleteStateMachines(target)],
    ['Agent Contexts', () => deleteAgentContexts(target)],
    ['policies', () => deleteRuntimePolicies(target, tenantStacks)],
    ['secrets', () => deleteRunTimeSecrets(target)],
  ];
  for (const [kind, remove] of runtimeSteps) {
    try {
      await remove();
    } catch (error) {
      record(kind, `${resourcePrefix(stage)}*`, 'FAILED', describeError(error));
    }
  }

  for (const stack of [...stacks].reverse()) await destroyStack(target, stack);

  step('What the stacks leave behind');
  await sweepParameters(target);
  for (const role of distinctAccounts(target)) {
    try {
      await sweepBuckets(target, role);
      await sweepLogGroups(target, role);
    } catch (error) {
      record('leftovers', `${role} account`, 'FAILED', describeError(error));
    }
  }

  step('Summary');
  console.log(
    table(
      ['Result', 'Kind', 'Name', 'Detail'],
      report.map((line) => [line.result, line.kind, line.name, line.detail]),
    ),
  );
  console.log(
    '\nNot touched: the CDK bootstrap stack (CDKToolkit). KMS keys are deleted by AWS after their waiting period and cost nothing while they wait.',
  );
  const open = report.filter((line) => line.result === 'FAILED' || line.result === 'left');
  if (open.length > 0) {
    console.log(
      `\n${open.length} item(s) were NOT removed. Read the table, fix the cause and run this again.`,
    );
    return 1;
  }
  const scheduled = report.filter((line) => line.result === 'scheduled').length;
  console.log(
    scheduled === 0
      ? `\nStage ${stage} is gone.`
      : `\nStage ${stage} is gone except ${scheduled} bucket(s) that empty themselves; run this again in three days.`,
  );
  return 0;
});
