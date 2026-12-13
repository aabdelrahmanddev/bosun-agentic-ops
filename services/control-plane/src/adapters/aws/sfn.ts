import {
  CreateStateMachineCommand,
  DescribeStateMachineCommand,
  ListTagsForResourceCommand,
  SendTaskFailureCommand,
  SendTaskSuccessCommand,
  SFNClient,
  StartExecutionCommand,
  StateMachineDoesNotExist,
  StopExecutionCommand,
  UpdateStateMachineCommand,
} from '@aws-sdk/client-sfn';
import {
  type Environment,
  EXECUTOR_ALIAS,
  executorFunctionName,
  PlatformError,
  PROJECT_TAG_VALUE,
  type StageName,
  stateMachineName,
  stateMachineRoleName,
  TAG_KEYS,
} from '@bosun/contracts';
import type { ExecutionStarter, StateMachineAdmin } from '../../ports/aws.ts';
import type { PoolSessions, SessionScope } from './sessions.ts';

/**
 * Step Functions in the pool account. The deployer role creates and updates state machines and publishes a
 * version per release; the starter role, scoped to the tenant by session tags, starts executions named after the
 * run id (a repeated start of the same run fails instead of starting a second one), stops them, and answers
 * approval and operator task tokens.
 */

export interface PoolTarget {
  readonly region: string;
  readonly stage: StageName;
  readonly poolAccountId: string;
}

export class StepFunctionsAdmin implements StateMachineAdmin {
  readonly #target: PoolTarget;
  readonly #client: SFNClient;

  /** `client` is for tests; in production the client signs with the deployer role. */
  constructor(target: PoolTarget, sessions: PoolSessions, client?: SFNClient) {
    this.#target = target;
    this.#client =
      client ??
      new SFNClient({
        region: target.region,
        credentials: sessions.provider('deployer'),
        maxAttempts: 3,
      });
  }

  executorAliasArn(environment: Environment): string {
    const { region, poolAccountId, stage } = this.#target;
    return `arn:aws:lambda:${region}:${poolAccountId}:function:${executorFunctionName(stage, environment)}:${EXECUTOR_ALIAS}`;
  }

  async deploy(request: Parameters<StateMachineAdmin['deploy']>[0]) {
    const { region, poolAccountId, stage } = this.#target;
    const name = stateMachineName(stage, request.tenantId, request.environment, request.workflow);
    const arn = `arn:aws:states:${region}:${poolAccountId}:stateMachine:${name}`;
    const definition = JSON.stringify(request.definition);
    const options = request.signal === undefined ? {} : { abortSignal: request.signal };
    const exists = await this.#client
      .send(new DescribeStateMachineCommand({ stateMachineArn: arn }), options)
      .then(() => true)
      .catch((error: unknown) => {
        if (error instanceof StateMachineDoesNotExist) return false;
        throw error;
      });
    if (!exists) {
      const created = await this.#client.send(
        new CreateStateMachineCommand({
          name,
          type: 'STANDARD',
          definition,
          roleArn: `arn:aws:iam::${poolAccountId}:role/${stateMachineRoleName(stage, request.environment)}`,
          publish: true,
          versionDescription: request.description.slice(0, 256),
          // The executor resolves the tenant from these tags; the teardown deletes only what carries both of ours.
          tags: [
            { key: TAG_KEYS.project, value: PROJECT_TAG_VALUE },
            { key: TAG_KEYS.stage, value: stage },
            { key: TAG_KEYS.tenant, value: request.tenantId },
            { key: TAG_KEYS.environment, value: request.environment },
          ],
          loggingConfiguration: { level: 'OFF' },
          tracingConfiguration: { enabled: true },
        }),
        options,
      );
      if (created.stateMachineVersionArn === undefined)
        throw new PlatformError('internal', 'No state machine version was published.');
      return { stateMachineArn: arn, versionArn: created.stateMachineVersionArn };
    }
    // Found by name only. The executor takes a run's tenant and environment from these tags, so updating a machine
    // tagged for anyone else would run this tenant's definition as theirs. A missing tag is a mismatch too.
    const listed = await this.#client.send(new ListTagsForResourceCommand({ resourceArn: arn }), options);
    const tags = new Map((listed.tags ?? []).map((tag) => [tag.key, tag.value]));
    if (
      tags.get(TAG_KEYS.tenant) !== request.tenantId ||
      tags.get(TAG_KEYS.environment) !== request.environment
    ) {
      throw new PlatformError(
        'isolation_violation',
        `The existing state machine ${name} is not tagged for this tenant environment; it was left unchanged.`,
        { details: { stateMachine: name } },
      );
    }
    const updated = await this.#client.send(
      new UpdateStateMachineCommand({
        stateMachineArn: arn,
        definition,
        publish: true,
        versionDescription: request.description.slice(0, 256),
      }),
      options,
    );
    if (updated.stateMachineVersionArn === undefined)
      throw new PlatformError('internal', 'No state machine version was published.');
    return { stateMachineArn: arn, versionArn: updated.stateMachineVersionArn };
  }
}

export class StepFunctionsExecutions implements ExecutionStarter {
  readonly #target: PoolTarget;
  readonly #sessions: PoolSessions;

  constructor(target: PoolTarget, sessions: PoolSessions) {
    this.#target = target;
    this.#sessions = sessions;
  }

  #client(scope: SessionScope): SFNClient {
    return new SFNClient({
      region: this.#target.region,
      credentials: this.#sessions.provider('starter', scope),
      maxAttempts: 3,
    });
  }

  async start(request: Parameters<ExecutionStarter['start']>[0]) {
    const client = this.#client({ tenantId: request.tenantId, environment: request.environment });
    const output = await client.send(
      new StartExecutionCommand({
        stateMachineArn: request.stateMachineVersionArn,
        name: request.runId,
        input: JSON.stringify(request.input),
        // The run's W3C trace id as an X-Ray root, so the execution joins the trace of the request that started it.
        ...(/^[0-9a-f]{32}$/.test(request.input.traceId)
          ? { traceHeader: `Root=1-${request.input.traceId.slice(0, 8)}-${request.input.traceId.slice(8)}` }
          : {}),
      }),
      request.signal === undefined ? {} : { abortSignal: request.signal },
    );
    if (output.executionArn === undefined)
      throw new PlatformError('internal', 'StartExecution returned no ARN.');
    return { executionArn: output.executionArn };
  }

  async stop(request: Parameters<ExecutionStarter['stop']>[0]) {
    const { region, poolAccountId, stage } = this.#target;
    const machine = stateMachineName(stage, request.tenantId, request.environment, request.workflow);
    const client = this.#client({ tenantId: request.tenantId, environment: request.environment });
    await client.send(
      new StopExecutionCommand({
        executionArn: `arn:aws:states:${region}:${poolAccountId}:execution:${machine}:${request.runId}`,
        error: 'Bosun.Cancelled',
        cause: request.cause.slice(0, 256),
      }),
      request.signal === undefined ? {} : { abortSignal: request.signal },
    );
  }

  async sendTaskResult(request: Parameters<ExecutionStarter['sendTaskResult']>[0]) {
    const client = this.#client({ tenantId: request.tenantId, environment: request.environment });
    const options = request.signal === undefined ? {} : { abortSignal: request.signal };
    if ('success' in request.result) {
      await client.send(
        new SendTaskSuccessCommand({
          taskToken: request.taskToken,
          output: JSON.stringify(request.result.success),
        }),
        options,
      );
      return;
    }
    await client.send(
      new SendTaskFailureCommand({
        taskToken: request.taskToken,
        error: request.result.failure.error,
        cause: request.result.failure.cause,
      }),
      options,
    );
  }
}
