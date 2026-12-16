import {
  type Action,
  type ApprovalId,
  type ApprovalRequest,
  type ApprovalRouting,
  type CompiledApprovalStep,
  type CompiledToolStep,
  canonicalAction,
  type JsonObject,
  type OperatorRequestMessage,
  OperatorRequestMessageSchema,
  PlatformError,
  payloadObjectPrefix,
  type Sha256Hex,
  type StepTaskOf,
  type ToolDescriptor,
  type UserId,
} from '@bosun/contracts';
import {
  actionHash,
  buildDenialApprovalRequest,
  buildGateApprovalRequest,
  deriveApprovalId,
  gateActionHash,
  resolveInput,
  toApprovalRequestMessage,
} from '@bosun/core';
import {
  appendAudit,
  compiledStep,
  currentItem,
  deployedBundle,
  emit,
  expressionScope,
  type RunEventBody,
  type TaskContext,
} from './run.ts';
import { prepareStepCall } from './steps.ts';

/**
 * The tasks a person ends (§6.3, §6.5): the `approval` task opens a request and returns, the `operator` task
 * parks the run; the state machine waits on the task token, which the control plane answers. A repeated
 * delivery of either task sends the same request again: the approval id is derived from the call, and the
 * control plane's write is keyed on it. The `wait_end` task records how the wait ended (D-038).
 */

async function authorOf(ctx: TaskContext): Promise<UserId> {
  const deployed = await deployedBundle(ctx, ctx.bundle.bundleHash);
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

/**
 * What an approval request binds to, rebuilt from the run state: the denied call of a tool step whose denial
 * asks for an approval, or the resolved input of an approval step. The request's id is derived from it, so
 * every stage of a request, and the record of its expiry, name the request the first stage opened.
 */
type ApprovalSubject =
  | {
      readonly origin: 'policy_denial';
      readonly step: CompiledToolStep;
      readonly routing: ApprovalRouting;
      readonly tool: ToolDescriptor;
      readonly action: Action;
      readonly actionHash: Sha256Hex;
    }
  | {
      readonly origin: 'gate';
      readonly step: CompiledApprovalStep;
      readonly routing: ApprovalRouting;
      readonly input: JsonObject;
      readonly actionHash: Sha256Hex;
    };

async function approvalSubject(
  ctx: TaskContext,
  task: StepTaskOf<'approval'> | StepTaskOf<'wait_end'>,
  origin: ApprovalSubject['origin'],
): Promise<ApprovalSubject> {
  const step = compiledStep(ctx, task.stepId);
  if (origin === 'policy_denial') {
    if (step.kind !== 'tool' || step.onDeny?.action !== 'approval') {
      throw new PlatformError('validation', 'Only a tool step whose denial asks for an approval opens one.');
    }
    const { tool, prepared } = await prepareStepCall(ctx, step, task);
    if (prepared.action === undefined) {
      // An approval token binds to a write's action; a denied read has nothing to bind to.
      throw new PlatformError('validation', 'A denied read cannot be approved.');
    }
    const { action: _action, ...routing } = step.onDeny;
    // Hashed as `buildDenialApprovalRequest` hashes it, so the id derived from it is the request's.
    const hash = actionHash(prepared.action);
    return { origin, step, routing, tool, action: prepared.action, actionHash: hash };
  }
  if (step.kind !== 'approval') throw new PlatformError('validation', 'Only an approval step opens a gate.');
  const item = await currentItem(ctx);
  const input = resolveInput(step.input, await expressionScope(ctx, item === undefined ? {} : { item }));
  // Hashed as `buildGateApprovalRequest` hashes it.
  const hash = gateActionHash({
    tenantId: ctx.identity.tenantId,
    environment: ctx.identity.environment,
    runId: task.runId,
    stepId: step.id,
    input,
  });
  return { origin, step, routing: step.approval, input, actionHash: hash };
}

/** The id the request builders give the request for `subject`, derived the same way. */
function approvalIdOf(ctx: TaskContext, task: StepTaskOf<'wait_end'>, subject: ApprovalSubject): ApprovalId {
  const itemKey = task.item?.key;
  return deriveApprovalId({
    tenantId: ctx.identity.tenantId,
    environment: ctx.identity.environment,
    runId: task.runId,
    stepId: subject.step.id,
    ...(itemKey === undefined ? {} : { itemKey }),
    actionHash: subject.actionHash,
  });
}

export async function openApproval(
  ctx: TaskContext,
  task: StepTaskOf<'approval'>,
): Promise<{ readonly approvalId: string }> {
  const authoredBy = await authorOf(ctx);
  const subject = await approvalSubject(ctx, task, task.origin);
  const { step } = subject;
  const itemKey = task.item?.key;
  const base = {
    tenantId: ctx.identity.tenantId,
    environment: ctx.identity.environment,
    runId: task.runId,
    stepId: step.id,
    ...(itemKey === undefined ? {} : { itemKey }),
    requestedBy: task.run.initiator,
    authoredBy,
  };
  let request: ApprovalRequest;
  if (subject.origin === 'policy_denial') {
    // The canonical action, for the approver to see exactly what will run; the message carries only its key.
    const actionRef = `${payloadObjectPrefix(ctx.identity.tenantId, ctx.identity.environment, task.runId)}actions/${subject.actionHash}.json`;
    await ctx.scope.objects.putIfAbsent(actionRef, canonicalAction(subject.action));
    request = buildDenialApprovalRequest(ctx.deps.clock, {
      ...base,
      routing: routingFor(subject.routing, task.stage),
      reason: 'Policy denied the call; it needs an approval to run.',
      action: subject.action,
      actionRef,
      tool: subject.tool,
    });
  } else {
    request = buildGateApprovalRequest(ctx.deps.clock, {
      ...base,
      routing: routingFor(subject.routing, task.stage),
      reason: 'The workflow asks for an approval at this step.',
      input: subject.input,
    });
  }
  await ctx.deps.queue.sendApproval(
    { ...toApprovalRequestMessage(request, task.taskToken), stage: task.stage, attempt: task.attempt },
    ctx.signal,
  );
  await appendAudit(ctx, `approval#${request.approvalId}#${task.stage}`, 'approval.requested', {
    stepId: step.id,
    ...(itemKey === undefined ? {} : { itemKey }),
    approvalId: request.approvalId,
    origin: request.origin,
    actionHash: request.actionHash,
    requiredRole: request.requiredRole,
  });
  const events: RunEventBody[] = [];
  // A standalone gate has no preceding tool task to start its trace. Both roles share one gate.
  if (subject.origin === 'gate' && task.stage === 'first') {
    events.push({
      type: 'step.started',
      kind: 'approval',
      stepId: step.id,
      ...(itemKey === undefined ? {} : { itemKey }),
      attempt: 1,
    });
  }
  if (task.stage === 'escalated') {
    // The compiled state machine opens the escalated stage only from the first stage's time-out, so the request
    // expired for the first role and has now moved to this one.
    events.push({
      type: 'approval.expired',
      stepId: step.id,
      ...(itemKey === undefined ? {} : { itemKey }),
      approvalId: request.approvalId,
      escalatedTo: request.requiredRole,
    });
  }
  events.push(
    {
      type: 'approval.requested',
      stepId: step.id,
      ...(itemKey === undefined ? {} : { itemKey }),
      approvalId: request.approvalId,
      actionHash: request.actionHash,
      requiredRole: request.requiredRole,
      expiresAt: request.expiresAt,
    },
    // Named by step and element, as the record of its end names it: elements of a `Map` wait at the same time.
    {
      type: 'run.parked',
      reason: 'approval',
      stepId: step.id,
      ...(itemKey === undefined ? {} : { itemKey }),
    },
  );
  await emit(ctx, events);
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
  await emit(ctx, [
    {
      type: 'run.parked',
      reason: 'operator',
      stepId: step.id,
      ...(itemKey === undefined ? {} : { itemKey }),
    },
  ]);
  return { parked: true };
}

/**
 * Records how a wait ended (D-038). The state machine runs this task between the wait and the state that acts
 * on how it ended, and routes on the wait's own result whatever happens here. The events are required: a lost
 * put fails the task, so that Step Functions delivers it again, and once those retries are spent the run goes on
 * without the events. A repeated delivery can put an event twice, under a new sequence number; the state's
 * time-out outlasts the function, so the repeat follows the first delivery's events and precedes the next
 * state's.
 */
export async function recordWaitEnd(
  ctx: TaskContext,
  task: StepTaskOf<'wait_end'>,
): Promise<{ readonly recorded: readonly string[] }> {
  const step = compiledStep(ctx, task.stepId);
  const itemKey = task.item?.key;
  const events: RunEventBody[] = [];
  const { ended } = task;
  if (ended.by === 'approval') {
    events.push({
      type: 'approval.decided',
      stepId: step.id,
      ...(itemKey === undefined ? {} : { itemKey }),
      approvalId: ended.result.approvalId,
      verdict: ended.result.decision === 'approved' ? 'approve' : 'reject',
      decidedBy: ended.result.decidedBy,
    });
    // Both answers are normal exit ports for a gate. A denied tool still has to run in the approved lane.
    if (step.kind === 'approval') {
      events.push({
        type: 'step.completed',
        stepId: step.id,
        ...(itemKey === undefined ? {} : { itemKey }),
        attempt: 1,
        port: ended.result.decision,
      });
    }
  } else if (ended.by === 'expiry') {
    // The state machine holds no answer to read the id from: it is derived again from what the request was for.
    const subject = await approvalSubject(ctx, task, ended.origin);
    events.push({
      type: 'approval.expired',
      stepId: step.id,
      ...(itemKey === undefined ? {} : { itemKey }),
      approvalId: approvalIdOf(ctx, task, subject),
    });
  }
  // Whatever ended the wait, it is no longer open, also when the run goes on to a failure. It ends the wait
  // `run.parked` opened under the same step and element; another element of the `Map` may still wait.
  events.push({ type: 'run.resumed', stepId: step.id, ...(itemKey === undefined ? {} : { itemKey }) });
  await emit(ctx, events, { required: true });
  return { recorded: events.map((event) => event.type) };
}
