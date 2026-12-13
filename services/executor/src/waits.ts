import {
  type ApprovalRouting,
  canonicalAction,
  type OperatorRequestMessage,
  OperatorRequestMessageSchema,
  PlatformError,
  payloadObjectPrefix,
  type StepTaskOf,
  type UserId,
} from '@bosun/contracts';
import {
  buildDenialApprovalRequest,
  buildGateApprovalRequest,
  resolveInput,
  toApprovalRequestMessage,
} from '@bosun/core';
import { appendAudit, compiledStep, currentItem, emit, expressionScope, type TaskContext } from './run.ts';
import { prepareStepCall } from './steps.ts';

/**
 * The tasks a person ends (§6.3, §6.5): the `approval` task opens a request and returns, the `operator` task
 * parks the run; the state machine waits on the task token, which the control plane answers. A repeated
 * delivery of either task sends the same request again: the approval id is derived from the call, and the
 * control plane's write is keyed on it.
 */

function authorOf(ctx: TaskContext): UserId {
  const deployed = Object.hasOwn(ctx.deployment.bundles, ctx.bundle.bundleHash)
    ? ctx.deployment.bundles[ctx.bundle.bundleHash]
    : undefined;
  if (deployed === undefined) {
    // Without the author the four-eyes rule (the author may not approve) cannot be applied, so no request.
    throw new PlatformError('validation', 'The deployment record does not list the bundle of this run.');
  }
  return deployed.authoredBy;
}

function routingFor(routing: ApprovalRouting, stage: 'first' | 'escalated'): ApprovalRouting {
  if (stage === 'first') return routing;
  if (routing.escalateTo === undefined)
    throw new PlatformError('validation', 'The approval has no escalation role.');
  return {
    role: routing.escalateTo,
    expires: routing.expires,
    ...(routing.limitAttr === undefined ? {} : { limitAttr: routing.limitAttr }),
  };
}

export async function openApproval(
  ctx: TaskContext,
  task: StepTaskOf<'approval'>,
): Promise<{ readonly approvalId: string }> {
  const step = compiledStep(ctx, task.stepId);
  const itemKey = task.item?.key;
  const base = {
    tenantId: ctx.identity.tenantId,
    environment: ctx.identity.environment,
    runId: task.runId,
    stepId: step.id,
    ...(itemKey === undefined ? {} : { itemKey }),
    requestedBy: task.run.initiator,
    authoredBy: authorOf(ctx),
  };
  let request: ReturnType<typeof buildGateApprovalRequest>;
  if (task.origin === 'policy_denial') {
    if (step.kind !== 'tool' || step.onDeny?.action !== 'approval') {
      throw new PlatformError('validation', 'Only a tool step whose denial asks for an approval opens one.');
    }
    const { tool, prepared } = await prepareStepCall(ctx, step, task);
    if (prepared.action === undefined) {
      // An approval token binds to a write's action; a denied read has nothing to bind to.
      throw new PlatformError('validation', 'A denied read cannot be approved.');
    }
    const { action: _action, ...routing } = step.onDeny;
    // The canonical action, for the approver to see exactly what will run; the message carries only its key.
    const actionRef = `${payloadObjectPrefix(ctx.identity.tenantId, ctx.identity.environment, task.runId)}actions/${prepared.actionHash}.json`;
    await ctx.scope.objects.putIfAbsent(actionRef, canonicalAction(prepared.action));
    request = buildDenialApprovalRequest(ctx.deps.clock, {
      ...base,
      routing: routingFor(routing, task.stage),
      reason: 'Policy denied the call; it needs an approval to run.',
      action: prepared.action,
      actionRef,
      tool,
    });
  } else {
    if (step.kind !== 'approval')
      throw new PlatformError('validation', 'Only an approval step opens a gate.');
    const item = await currentItem(ctx);
    const input = resolveInput(step.input, await expressionScope(ctx, item === undefined ? {} : { item }));
    request = buildGateApprovalRequest(ctx.deps.clock, {
      ...base,
      routing: routingFor(step.approval, task.stage),
      reason: 'The workflow asks for an approval at this step.',
      input,
    });
  }
  await ctx.deps.queue.sendApproval(toApprovalRequestMessage(request, task.taskToken), ctx.signal);
  await appendAudit(ctx, `approval#${request.approvalId}#${task.stage}`, 'approval.requested', {
    stepId: step.id,
    ...(itemKey === undefined ? {} : { itemKey }),
    approvalId: request.approvalId,
    origin: request.origin,
    actionHash: request.actionHash,
    requiredRole: request.requiredRole,
  });
  await emit(ctx, [
    {
      type: 'approval.requested',
      stepId: step.id,
      ...(itemKey === undefined ? {} : { itemKey }),
      approvalId: request.approvalId,
      actionHash: request.actionHash,
      requiredRole: request.requiredRole,
      expiresAt: request.expiresAt,
    },
    { type: 'run.parked', reason: 'approval', stepId: step.id },
  ]);
  return { approvalId: request.approvalId };
}

export async function parkForOperator(
  ctx: TaskContext,
  task: StepTaskOf<'operator'>,
): Promise<{ readonly parked: true }> {
  const step = compiledStep(ctx, task.stepId);
  const itemKey = task.item?.key;
  let call: Pick<OperatorRequestMessage, 'tool' | 'idempotencyKey' | 'actionHash' | 'ledgerState'> = {};
  if (step.kind === 'tool') {
    const { tool, prepared } = await prepareStepCall(ctx, step, task);
    const entry =
      prepared.idempotencyKey === undefined
        ? undefined
        : await ctx.scope.ledger.getEntry({
            tenantId: ctx.identity.tenantId,
            environment: ctx.identity.environment,
            idempotencyKey: prepared.idempotencyKey,
          });
    call = {
      tool: tool.mcpName,
      ...(prepared.idempotencyKey === undefined ? {} : { idempotencyKey: prepared.idempotencyKey }),
      ...(prepared.actionHash === undefined ? {} : { actionHash: prepared.actionHash }),
      ...(entry === undefined ? {} : { ledgerState: entry.state }),
    };
  }
  const message = OperatorRequestMessageSchema.parse({
    kind: 'operator',
    tenantId: ctx.identity.tenantId,
    environment: ctx.identity.environment,
    runId: task.runId,
    stepId: step.id,
    ...(itemKey === undefined ? {} : { itemKey }),
    reason: task.reason,
    ...call,
    requestedAt: ctx.deps.clock.now().toISOString(),
    taskToken: task.taskToken,
  });
  await ctx.deps.queue.sendOperator(message, ctx.signal);
  await appendAudit(ctx, `operator#${task.statePath}#${task.attempt}#${task.reason}`, 'run.parked', {
    stepId: step.id,
    ...(itemKey === undefined ? {} : { itemKey }),
    reason: task.reason,
    ...(call.idempotencyKey === undefined ? {} : { idempotencyKey: call.idempotencyKey }),
  });
  await emit(ctx, [{ type: 'run.parked', reason: 'operator', stepId: step.id }]);
  return { parked: true };
}
