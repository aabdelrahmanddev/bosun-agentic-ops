import {
  approvalTokenObjectKey,
  type CompiledRuleStep,
  type CompiledToolStep,
  DEFAULT_PORT,
  DEMO_TOOL_CATALOGUE,
  findTool,
  PlatformError,
  type StepTaskOf,
  type StepTaskOutput,
  splitMcpToolName,
  type ToolDescriptor,
} from '@bosun/contracts';
import {
  evaluateRuleStep,
  FREIGHT_RULES,
  type PreparedToolCall,
  prepareToolCall,
  resolveInput,
} from '@bosun/core';
import { appendAudit, completeStep, currentItem, emit, expressionScope, type TaskContext } from './run.ts';
import { governedCall } from './tool-call.ts';

/** The `step` tasks of kind `tool` and `rule` (§6.3). */

export interface StepCall {
  readonly tool: ToolDescriptor;
  readonly prepared: PreparedToolCall;
  readonly itemKey?: string;
}

/**
 * The call of a tool step, exactly as the step makes it: input resolved against the run state, the
 * platform-derived key written into the key argument, and for a write the canonical action and its hash.
 * The approval and operator tasks rebuild it the same way, so an approval binds to the call that is repeated.
 */
export async function prepareStepCall(
  ctx: TaskContext,
  step: CompiledToolStep,
  task: { readonly item?: { readonly key: string } | undefined },
): Promise<StepCall> {
  const tool = findTool(DEMO_TOOL_CATALOGUE, step.tool);
  if (tool === undefined)
    throw new PlatformError('validation', `The tool ${step.tool} is not in the catalogue.`);
  const item = await currentItem(ctx);
  const scope = await expressionScope(ctx, item === undefined ? {} : { item });
  const input = resolveInput(step.input, scope);
  const { target } = splitMcpToolName(step.tool);
  const connectionId = Object.hasOwn(ctx.deployment.connections, target)
    ? ctx.deployment.connections[target]
    : undefined;
  if (connectionId === undefined) {
    throw new PlatformError('validation', `No connection is deployed for the target "${target}".`);
  }
  const itemKey = task.item?.key;
  const prepared = prepareToolCall({
    step,
    tool,
    tenantId: ctx.identity.tenantId,
    environment: ctx.identity.environment,
    runId: ctx.task.runId,
    ...(itemKey === undefined ? {} : { itemKey }),
    input,
    connectionId,
  });
  return { tool, prepared, ...(itemKey === undefined ? {} : { itemKey }) };
}

function stepTimeoutMs(ctx: TaskContext, timeoutSeconds: number): number {
  return Math.min(timeoutSeconds * 1000, Math.max(1000, ctx.deadlineMs - ctx.deps.clock.now().getTime()));
}

export async function runToolStep(
  ctx: TaskContext,
  task: StepTaskOf<'step'>,
  step: CompiledToolStep,
): Promise<StepTaskOutput> {
  const done = await ctx.scope.steps.getStep(task.runId, task.statePath);
  if (done !== undefined)
    return { port: done.port, ...(done.outputRef === undefined ? {} : { outputRef: done.outputRef }) };

  const { tool, prepared, itemKey } = await prepareStepCall(ctx, step, task);
  let approvalToken: string | undefined;
  if (task.lane === 'approved') {
    if (task.approvalId === undefined)
      throw new PlatformError('approval_required', 'The approved lane names no approval.');
    approvalToken = await ctx.scope.objects.getText(
      approvalTokenObjectKey(ctx.identity.tenantId, ctx.identity.environment, task.runId, task.approvalId),
    );
    if (approvalToken === undefined)
      throw new PlatformError('approval_required', 'The approval token is missing.');
    approvalToken = approvalToken.trim();
  }
  await emit(ctx, [
    {
      type: 'step.started',
      stepId: step.id,
      ...(itemKey === undefined ? {} : { itemKey }),
      kind: 'tool',
      attempt: task.attempt + 1,
    },
  ]);
  const result = await governedCall(ctx, {
    stepId: step.id,
    ...(itemKey === undefined ? {} : { itemKey }),
    tool,
    input: prepared.input,
    ...(prepared.idempotencyKey === undefined ? {} : { idempotencyKey: prepared.idempotencyKey }),
    ...(prepared.actionHash === undefined ? {} : { actionHash: prepared.actionHash }),
    ...(prepared.amount === undefined ? {} : { amountMinor: prepared.amount.amountMinor }),
    lane: task.lane,
    ...(approvalToken === undefined ? {} : { approvalToken }),
    ...(step.reconcile === undefined ? {} : { reconcile: step.reconcile }),
    lastAttempt: task.attempt + 1 >= step.retry.maxAttempts,
    timeoutMs: stepTimeoutMs(ctx, step.timeoutSeconds),
  });
  // A refused call is not a failure of the task: the state machine routes the port (§6.3, `onDeny`).
  if (result.kind === 'denied') return { port: 'denied' };

  const write =
    prepared.idempotencyKey === undefined || prepared.actionHash === undefined
      ? undefined
      : { tool: tool.mcpName, idempotencyKey: prepared.idempotencyKey, actionHash: prepared.actionHash };
  const record = await completeStep(ctx, {
    port: DEFAULT_PORT,
    output: result.output,
    ...(write === undefined ? {} : { write }),
  });
  if (write !== undefined) {
    await appendAudit(ctx, `write#${write.idempotencyKey}`, 'tool.write', {
      stepId: step.id,
      ...(itemKey === undefined ? {} : { itemKey }),
      tool: write.tool,
      lane: task.lane,
      idempotencyKey: write.idempotencyKey,
      actionHash: write.actionHash,
      outputHash: record.outputHash,
      ...(task.approvalId === undefined ? {} : { approvalId: task.approvalId }),
    });
  }
  await emit(ctx, [
    {
      type: 'step.completed',
      stepId: step.id,
      ...(itemKey === undefined ? {} : { itemKey }),
      attempt: task.attempt + 1,
      port: record.port,
      ...(record.outputRef === undefined ? {} : { outputRef: record.outputRef }),
      outputHash: record.outputHash,
    },
  ]);
  return { port: record.port, ...(record.outputRef === undefined ? {} : { outputRef: record.outputRef }) };
}

/** A rule step: the ontology's approved rules over the resolved input. No model, no network. */
export async function runRuleStep(
  ctx: TaskContext,
  task: StepTaskOf<'step'>,
  step: CompiledRuleStep,
): Promise<StepTaskOutput> {
  const done = await ctx.scope.steps.getStep(task.runId, task.statePath);
  if (done !== undefined) return { port: done.port };
  const item = await currentItem(ctx);
  const input = resolveInput(step.input, await expressionScope(ctx, item === undefined ? {} : { item }));
  const itemKey = task.item?.key;
  await emit(ctx, [
    {
      type: 'step.started',
      stepId: step.id,
      ...(itemKey === undefined ? {} : { itemKey }),
      kind: 'rule',
      attempt: task.attempt + 1,
    },
  ]);
  const evaluation = evaluateRuleStep(FREIGHT_RULES, step.rules, input);
  if (!step.ports.includes(evaluation.port)) {
    throw new PlatformError(
      'validation',
      `The rules answered the port "${evaluation.port}", which the step does not declare.`,
    );
  }
  const record = await completeStep(ctx, { port: evaluation.port, output: evaluation.outputs });
  // Ids and outcomes only: an explanation can quote input values, which an audit record never carries.
  await appendAudit(ctx, `rule#${task.statePath}`, 'rule.evaluated', {
    stepId: step.id,
    ...(itemKey === undefined ? {} : { itemKey }),
    port: record.port,
    rules: evaluation.evaluations.map((rule) => ({ iri: rule.iri, port: rule.port, passed: rule.passed })),
    outputHash: record.outputHash,
  });
  await emit(ctx, [
    {
      type: 'step.completed',
      stepId: step.id,
      ...(itemKey === undefined ? {} : { itemKey }),
      attempt: task.attempt + 1,
      port: record.port,
      outputHash: record.outputHash,
    },
  ]);
  return { port: record.port };
}

export { stepTimeoutMs };
