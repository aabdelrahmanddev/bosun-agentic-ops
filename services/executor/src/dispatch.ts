import {
  type ForeachTaskOutput,
  isPlatformError,
  PlatformError,
  STEP_ERRORS,
  type StepTaskInput,
  StepTaskInputSchema,
  type StepTaskOutput,
} from '@bosun/contracts';
import { StepError, toStepError } from '@bosun/core';
import { runAgentStep } from './agent.ts';
import { compensateStep, finishRun, resolveItems } from './flow.ts';
import type { ExecutorDeps } from './ports.ts';
import { compiledStep, emit, openTask, type TaskContext } from './run.ts';
import { runRuleStep, runToolStep } from './steps.ts';
import { openApproval, parkForOperator, recordWaitEnd } from './waits.ts';

/**
 * One Step Functions task: parse the input, take the tenant from the invoking state machine, open the
 * tenant-scoped context, run the task, and turn every failure into the step error the compiled state
 * machine catches (`toStepError`, so the names match by construction).
 */

/** What a task answers: Step Functions keeps `port` or `itemKeys`; the rest is for the execution history. */
export type TaskResult =
  | StepTaskOutput
  | ForeachTaskOutput
  | { readonly approvalId: string }
  | { readonly parked: true }
  | { readonly recorded: readonly string[] }
  | { readonly undone: number }
  | { readonly outcome: string };

/** AWS SDK errors that say the call had no effect and may be tried again. */
const TRANSIENT = new Set([
  'ThrottlingException',
  'ProvisionedThroughputExceededException',
  'RequestLimitExceeded',
  'TooManyRequestsException',
  'ServiceUnavailable',
  'ServiceUnavailableException',
  'InternalServerError',
  'InternalFailure',
  'TransactionConflictException',
  'TimeoutError',
  'AbortError',
  'RequestTimeout',
  'SlowDown',
]);

function transient(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (TRANSIENT.has(error.name)) return true;
  const metadata = '$metadata' in error && typeof error.$metadata === 'object' ? error.$metadata : undefined;
  const status =
    metadata !== null && metadata !== undefined && 'httpStatusCode' in metadata
      ? metadata.httpStatusCode
      : undefined;
  return typeof status === 'number' && status >= 500;
}

/**
 * Infrastructure errors around the decision paths (a throttled step-store read, an S3 time-out) become
 * `Bosun.Retryable`: they had no effect, and the write path itself only ever retries through the ledger.
 * Anything not recognised stays fatal, as `toStepError` decides.
 */
export function classify(error: unknown): StepError {
  if (error instanceof StepError || isPlatformError(error)) return toStepError(error);
  if (transient(error))
    return toStepError(new PlatformError('upstream_timeout', 'A dependency did not answer.'));
  return toStepError(error);
}

async function run(ctx: TaskContext, task: StepTaskInput): Promise<TaskResult> {
  if (await ctx.scope.steps.markOnce(task.runId, 'started')) {
    await emit(ctx, [
      {
        type: 'run.started',
        workflow: ctx.bundle.manifest.workflow,
        bundleHash: ctx.bundle.bundleHash,
        initiator: task.run.initiator,
        persona: ctx.plan.persona,
        triggerRef: task.run.triggerRef,
      },
    ]);
  }
  switch (task.task) {
    case 'step': {
      const step = compiledStep(ctx, task.stepId);
      if (step.kind !== task.kind)
        throw new PlatformError('validation', 'The task kind does not match the step.');
      switch (step.kind) {
        case 'tool':
          return runToolStep(ctx, task, step);
        case 'rule':
          return runRuleStep(ctx, task, step);
        case 'agent':
          return runAgentStep(ctx, task, step);
        case 'approval':
          // An approval step waits on a task token, which only the `approval` task has.
          throw new PlatformError('validation', 'An approval step runs as an approval task.');
      }
      break;
    }
    case 'foreach':
      return resolveItems(ctx, task);
    case 'approval':
      return openApproval(ctx, task);
    case 'operator':
      return parkForOperator(ctx, task);
    case 'wait_end':
      return recordWaitEnd(ctx, task);
    case 'compensate':
      return compensateStep(ctx, task);
    case 'finish':
      return finishRun(ctx, task);
  }
  throw new PlatformError('validation', 'Unknown task.');
}

export async function runTask(deps: ExecutorDeps, input: unknown, signal: AbortSignal): Promise<TaskResult> {
  const parsed = StepTaskInputSchema.safeParse(input);
  if (!parsed.success) {
    deps.logger.error('task input not understood');
    throw new StepError(STEP_ERRORS.fatal, 'validation: the task input does not match its schema');
  }
  const task = parsed.data;
  let ctx: TaskContext | undefined;
  try {
    ctx = await openTask(deps, task, signal);
    return await run(ctx, task);
  } catch (error) {
    const stepError = classify(error);
    const logger = ctx?.logger ?? deps.logger.child({ runId: task.runId, traceId: task.run.traceId });
    logger.warn('task failed', {
      task: task.task,
      error: stepError.name,
      code: isPlatformError(error) ? error.code : undefined,
    });
    if (ctx !== undefined && task.task === 'step') {
      const code = isPlatformError(error)
        ? error.code
        : stepError.name === STEP_ERRORS.outcomeUnknown
          ? 'tool_outcome_unknown'
          : 'internal';
      await emit(ctx, [
        {
          type: 'step.failed',
          stepId: task.stepId,
          ...(task.item === undefined ? {} : { itemKey: task.item.key }),
          attempt: task.attempt + 1,
          error: { code, message: stepError.message.slice(0, 300) },
        },
      ]);
    }
    throw stepError;
  }
}
