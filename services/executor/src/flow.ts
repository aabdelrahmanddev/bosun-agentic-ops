import {
  DEMO_TOOL_CATALOGUE,
  type ErrorCode,
  type ForeachTaskOutput,
  findTool,
  IdempotencyKeySchema,
  MAX_INLINE_MAP_ITEMS,
  PlatformError,
  STEP_ERRORS,
  type StepTaskOf,
  splitMcpToolName,
} from '@bosun/contracts';
import { prepareCompensation, resolveForeach, resolveInput } from '@bosun/core';
import {
  appendAudit,
  compiledStep,
  emit,
  expressionScope,
  itemKeyOf,
  outputOf,
  type TaskContext,
} from './run.ts';
import { stepTimeoutMs } from './steps.ts';
import { governedCall } from './tool-call.ts';

/** The `foreach`, `compensate` and `finish` tasks (§6.3). */

export async function resolveItems(
  ctx: TaskContext,
  task: StepTaskOf<'foreach'>,
): Promise<ForeachTaskOutput> {
  const step = compiledStep(ctx, task.stepId);
  if (step.foreach === undefined)
    throw new PlatformError('validation', `The step "${step.id}" has no foreach.`);
  const items = resolveForeach(step.foreach, await expressionScope(ctx));
  if (items.length > MAX_INLINE_MAP_ITEMS) {
    throw new PlatformError('validation', `A foreach may yield at most ${MAX_INLINE_MAP_ITEMS} items.`);
  }
  // First writer wins, so a repeated foreach task answers the keys of the list the first one stored.
  const stored = await ctx.scope.steps.putItemsIfAbsent(task.runId, step.id, items);
  return { itemKeys: stored.map((item, index) => itemKeyOf(index, item)) };
}

/**
 * Undoes the committed writes of one step, newest first, each through the same governed path as any call,
 * keyed `comp:<key of the write>` (`prepareCompensation`). The ledger makes a compensation idempotent: run
 * again, it finds its own committed entry and replays instead of calling the target a second time. A write
 * whose entry is not committed is skipped; one whose outcome is open was parked for a person already.
 */
export async function compensateStep(
  ctx: TaskContext,
  task: StepTaskOf<'compensate'>,
): Promise<{ readonly undone: number }> {
  const step = compiledStep(ctx, task.stepId);
  if (step.kind !== 'tool' || step.compensate === undefined) return { undone: 0 };
  const compensate = step.compensate;
  const tool = findTool(DEMO_TOOL_CATALOGUE, compensate.tool);
  if (tool === undefined)
    throw new PlatformError('validation', `The tool ${compensate.tool} is not in the catalogue.`);
  const { target } = splitMcpToolName(compensate.tool);
  const connectionId = Object.hasOwn(ctx.deployment.connections, target)
    ? ctx.deployment.connections[target]
    : undefined;
  if (connectionId === undefined)
    throw new PlatformError('validation', `No connection is deployed for "${target}".`);

  const records = (await ctx.scope.steps.listSteps(task.runId))
    .filter((record) => record.stepId === step.id && record.write !== undefined)
    .sort((left, right) => right.completedSeq - left.completedSeq);
  const items = await ctx.scope.steps.getItems(task.runId, step.id);
  let undone = 0;
  let failed = 0;
  for (const record of records) {
    const write = record.write;
    if (write === undefined) continue;
    const originalKey = IdempotencyKeySchema.parse(write.idempotencyKey);
    const entry = await ctx.scope.ledger.getEntry({
      tenantId: ctx.identity.tenantId,
      environment: ctx.identity.environment,
      idempotencyKey: originalKey,
    });
    if (entry?.state !== 'COMMITTED' || entry.actionHash !== write.actionHash) {
      ctx.logger.warn('write not compensated: not committed', { tool: write.tool, state: entry?.state });
      continue;
    }
    const item = record.itemIndex === undefined ? undefined : items?.[record.itemIndex];
    const scope = await expressionScope(ctx, {
      ...(item === undefined ? {} : { item }),
      result: await outputOf(ctx, record),
    });
    const prepared = prepareCompensation({
      tenantId: ctx.identity.tenantId,
      environment: ctx.identity.environment,
      tool,
      input: resolveInput(compensate.input, scope),
      originalKey,
      connectionId,
    });
    const itemKey = record.itemKey;
    await emit(ctx, [
      {
        type: 'compensation.started',
        stepId: step.id,
        ...(itemKey === undefined ? {} : { itemKey }),
        tool: tool.mcpName,
        idempotencyKey: prepared.idempotencyKey,
      },
    ]);
    let outcome: 'succeeded' | 'failed' = 'failed';
    try {
      const result = await governedCall(ctx, {
        stepId: step.id,
        ...(itemKey === undefined ? {} : { itemKey }),
        tool,
        input: prepared.input,
        idempotencyKey: prepared.idempotencyKey,
        actionHash: prepared.actionHash,
        lane: 'step',
        lastAttempt: true,
        timeoutMs: stepTimeoutMs(ctx, step.timeoutSeconds),
      });
      outcome = result.kind === 'success' ? 'succeeded' : 'failed';
    } catch (error) {
      // Recorded as failed and handed to a person below; the rest of the chain still runs.
      ctx.logger.error('compensation call failed', {
        tool: tool.mcpName,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
    await emit(ctx, [
      {
        type: 'compensation.completed',
        stepId: step.id,
        ...(itemKey === undefined ? {} : { itemKey }),
        tool: tool.mcpName,
        outcome,
      },
    ]);
    await appendAudit(ctx, `compensation#${prepared.idempotencyKey}#${outcome}`, 'compensation', {
      stepId: step.id,
      ...(itemKey === undefined ? {} : { itemKey }),
      tool: tool.mcpName,
      idempotencyKey: prepared.idempotencyKey,
      undoes: originalKey,
      outcome,
    });
    if (outcome === 'succeeded') undone += 1;
    else failed += 1;
  }
  if (failed > 0) {
    // The state machine catches this and goes on with the chain; the failed undo is a task for a person.
    throw new PlatformError(
      'tool_outcome_unknown',
      `${failed} compensation(s) of "${step.id}" did not succeed.`,
    );
  }
  return { undone };
}

/** The error code a failed run reports, from the step error name Step Functions recorded. */
function codeOf(name: string): ErrorCode {
  switch (name) {
    case STEP_ERRORS.policyDenied:
      return 'policy_denied';
    case STEP_ERRORS.approvalRejected:
      return 'approval_invalid';
    case STEP_ERRORS.approvalExpired:
      return 'approval_required';
    case STEP_ERRORS.outcomeUnknown:
      return 'tool_outcome_unknown';
    case STEP_ERRORS.budgetExceeded:
      return 'budget_exceeded';
    case STEP_ERRORS.deadlineExceeded:
    case 'States.Timeout':
      return 'deadline_exceeded';
    case STEP_ERRORS.throttled:
      return 'rate_limited';
    case STEP_ERRORS.retryable:
      return 'upstream_timeout';
    default:
      return 'internal';
  }
}

/** Closes the run: the final audit record, then `run.completed` with its hash, or `run.failed`. */
export async function finishRun(
  ctx: TaskContext,
  task: StepTaskOf<'finish'>,
): Promise<{ readonly outcome: string }> {
  const { spentMicroUsd } = await ctx.scope.steps.budget(task.runId);
  const code = task.error === undefined ? undefined : codeOf(task.error.Error);
  const record = await appendAudit(ctx, `finish#${task.outcome}`, `run.${task.outcome}`, {
    bundleHash: ctx.bundle.bundleHash,
    costMicroUsd: spentMicroUsd,
    ...(code === undefined ? {} : { error: code }),
  });
  if (task.outcome === 'completed') {
    await emit(
      ctx,
      [
        {
          type: 'run.completed',
          costMicroUsd: spentMicroUsd,
          ...(record === undefined ? {} : { auditHash: record.hash }),
        },
      ],
      { required: true },
    );
  } else {
    await emit(
      ctx,
      [
        {
          type: 'run.failed',
          // A fixed message: the recorded `Cause` can quote a stack or a payload.
          error: { code: code ?? 'internal', message: `The run failed (${task.error?.Error ?? 'unknown'}).` },
          costMicroUsd: spentMicroUsd,
        },
      ],
      { required: true },
    );
  }
  return { outcome: task.outcome };
}
