import {
  DescribeExecutionCommand,
  ListExecutionsCommand,
  ListStateMachinesCommand,
  type SFNClient,
  StopExecutionCommand,
} from '@aws-sdk/client-sfn';
import { resourcePrefix, type StageName, type TenantId } from '@bosun/contracts';
import { errorName } from '../../../scripts/lib/common.ts';
import { within } from './aws.ts';
import { retryIdempotent } from './retry.ts';

/**
 * The Step Functions side of a run, in the pool account. A run's id is its execution name, so the runner can
 * show the execution's own status next to the platform's, and the reset can stop what the platform's cancel
 * did not reach (a rehearsal interrupted before the run was registered, for example).
 */

const CALL_MS = 15_000;

/** The prefix of every state machine of a tenant in a stage (`bosun-<stage>-<tenant>-<env>-<workflow>`). */
export function tenantStateMachinePrefix(stage: StageName, tenant: TenantId): string {
  return `${resourcePrefix(stage)}-${tenant}-`;
}

export async function tenantStateMachines(
  sfn: SFNClient,
  stage: StageName,
  tenant: TenantId,
): Promise<{ name: string; arn: string }[]> {
  const prefix = tenantStateMachinePrefix(stage, tenant);
  const found: { name: string; arn: string }[] = [];
  let token: string | undefined;
  do {
    const page = await retryIdempotent(() =>
      sfn.send(new ListStateMachinesCommand({ ...(token === undefined ? {} : { nextToken: token }) }), {
        abortSignal: within(CALL_MS),
      }),
    );
    for (const machine of page.stateMachines ?? []) {
      if (machine.name?.startsWith(prefix) === true && machine.stateMachineArn !== undefined) {
        found.push({ name: machine.name, arn: machine.stateMachineArn });
      }
    }
    token = page.nextToken;
  } while (token !== undefined);
  return found;
}

/** Stops every running execution of the tenant's state machines. Stopping twice is harmless. */
export async function stopRunningExecutions(
  sfn: SFNClient,
  stage: StageName,
  tenant: TenantId,
  cause: string,
): Promise<string[]> {
  const stopped: string[] = [];
  for (const machine of await tenantStateMachines(sfn, stage, tenant)) {
    let token: string | undefined;
    do {
      const page = await retryIdempotent(() =>
        sfn.send(
          new ListExecutionsCommand({
            stateMachineArn: machine.arn,
            statusFilter: 'RUNNING',
            ...(token === undefined ? {} : { nextToken: token }),
          }),
          { abortSignal: within(CALL_MS) },
        ),
      );
      for (const execution of page.executions ?? []) {
        if (execution.executionArn === undefined) continue;
        await retryIdempotent(() =>
          sfn.send(
            new StopExecutionCommand({ executionArn: execution.executionArn, cause, error: 'DemoReset' }),
            {
              abortSignal: within(CALL_MS),
            },
          ),
        );
        stopped.push(`${machine.name}/${execution.name ?? execution.executionArn}`);
      }
      token = page.nextToken;
    } while (token !== undefined);
  }
  return stopped;
}

/**
 * The ARN of an execution, from the ARN of its state machine or of one of its versions (the registry records
 * the version): `arn:<partition>:states:<region>:<account>:execution:<state machine>:<execution name>`.
 */
export function executionArnOf(stateMachineOrVersionArn: string, executionName: string): string {
  const parts = stateMachineOrVersionArn.split(':');
  const [arn, partition, service, region, account, resource, machine] = parts;
  if (arn !== 'arn' || service !== 'states' || resource !== 'stateMachine' || machine === undefined) {
    throw new Error(`Not a state machine ARN: ${stateMachineOrVersionArn}`);
  }
  return ['arn', partition, 'states', region, account, 'execution', machine, executionName].join(':');
}

/** The status of the execution named after a run. Undefined when there is no such execution (yet). */
export async function executionStatus(
  sfn: SFNClient,
  stateMachineOrVersionArn: string,
  executionName: string,
): Promise<{ status: string; executionArn: string } | undefined> {
  const executionArn = executionArnOf(stateMachineOrVersionArn, executionName);
  try {
    const described = await retryIdempotent(() =>
      sfn.send(new DescribeExecutionCommand({ executionArn }), { abortSignal: within(CALL_MS) }),
    );
    return { status: described.status ?? 'UNKNOWN', executionArn };
  } catch (error) {
    if (errorName(error) === 'ExecutionDoesNotExist') return undefined;
    throw error;
  }
}
