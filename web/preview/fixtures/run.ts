import {
  ApprovalDecisionSchema,
  type ApprovalId,
  ApprovalRequestSchema,
  AuditVerificationSchema,
  PolicyDecisionRecordSchema,
  RunCostSchema,
  type RunEvent,
  RunEventSchema,
  type RunId,
  RunSummarySchema,
  RunTraceSchema,
  StepRecordSchema,
  type UserId,
} from '@bosun/contracts';
import {
  CONTAINERS,
  FEE_MINOR,
  HOUR,
  hash,
  iso,
  MODELS,
  RUN_LIMIT_MINOR,
  SHIPMENT,
  TMS_CONNECTION,
  USERS,
} from './base.ts';
import { POLICY } from './policies.ts';

/** One run of the demo's stage 7, replayed on a clock. */
export interface ScriptedRun {
  runId: RunId;
  approvalId: ApprovalId;
  startedAt: number;
  initiator: string;
  /** Milliseconds between two events. */
  tick: number;
  /** The approver's decision on the third fee. Until there is one, the run stays parked. */
  decision?: { verdict: 'approve' | 'reject'; at: number; by: UserId; reason: string };
  /** Set when an operator stopped the run: nothing later in the script happens. */
  cancelled?: { at: number; by: UserId; reason: string };
}

type Draft = { type: RunEvent['type'] } & Record<string, unknown>;

const feeKey = (container: string) => `biz:${hash(`fee-${container}`).slice(0, 24)}`;
const weightKey = (container: string) => `biz:${hash(`weight-${container}`).slice(0, 24)}`;

const step = (stepId: string, itemKey?: string) => (itemKey === undefined ? { stepId } : { stepId, itemKey });

const started = (stepId: string, kind: string, itemKey?: string): Draft => ({
  type: 'step.started',
  ...step(stepId, itemKey),
  kind,
  attempt: 1,
});

const completed = (stepId: string, itemKey?: string, port?: string): Draft => ({
  type: 'step.completed',
  ...step(stepId, itemKey),
  attempt: 1,
  ...(port === undefined ? {} : { port }),
});

const tool = (
  stepId: string,
  name: string,
  lane: 'agent' | 'step' | 'approved',
  rest: Record<string, unknown> = {},
  itemKey?: string,
): Draft => ({
  type: 'tool.called',
  ...step(stepId, itemKey),
  tool: name,
  lane,
  decision: 'allowed',
  outcome: 'succeeded',
  latencyMs: 180,
  ...rest,
});

const model = (
  stepId: string,
  role: 'extract' | 'agent',
  input: number,
  output: number,
  cost: number,
): Draft => ({
  type: 'model.called',
  stepId,
  modelId: MODELS[role],
  modelRole: role,
  fallback: false,
  inputTokens: input,
  outputTokens: output,
  latencyMs: role === 'extract' ? 1840 : 4210,
  costMicroUsd: cost,
});

/** Everything up to the moment the run parks: reads, the agent's work, two fees allowed, the third blocked. */
function beforeDecision(run: ScriptedRun): Draft[] {
  const [first, second, third] = CONTAINERS;
  return [
    {
      type: 'run.started',
      workflow: 'manifest-discrepancy@1',
      bundleHash: hash('bundle'),
      initiator: run.initiator,
      persona: 'svc-ocean-import',
      triggerRef: `hanse/test/triggers/${run.runId}.json`,
    },
    started('extract', 'agent'),
    model('extract', 'extract', 3120, 412, 2100),
    completed('extract'),
    started('booking', 'tool'),
    tool('booking', 'tms___getShipment', 'step', { latencyMs: 212 }),
    completed('booking'),
    started('validate', 'rule'),
    completed('validate', undefined, 'discrepancy'),
    started('investigate', 'agent'),
    {
      type: 'context.queried',
      stepId: 'investigate',
      ref: {
        query:
          'What applies when a declared container weight differs from the booking for consignee Baltic Timber?',
        resultHash: hash('context-answer'),
        ontologyVersion: 'hf-ontology@12',
        asOf: iso(run.startedAt - 35 * 60_000),
        persona: 'svc-ocean-import',
      },
      latencyMs: 640,
    },
    model('investigate', 'agent', 6840, 512, 18400),
    tool('investigate', 'tms___listContainerEvents', 'agent', { latencyMs: 164 }),
    model('investigate', 'agent', 7910, 604, 21300),
    tool('investigate', 'tms___createException', 'agent', {
      idempotencyKey: `${run.runId}:investigate`,
      ledgerState: 'COMMITTED',
      latencyMs: 238,
    }),
    model('investigate', 'agent', 6120, 498, 16900),
    completed('investigate'),
    ...[first, second].flatMap((container) => [
      started('post-fees', 'tool', container),
      tool(
        'post-fees',
        'tms___postCharge',
        'step',
        { idempotencyKey: feeKey(container), ledgerState: 'COMMITTED', latencyMs: 226 },
        container,
      ),
      completed('post-fees', container),
    ]),
    started('post-fees', 'tool', third),
    tool(
      'post-fees',
      'tms___postCharge',
      'step',
      { decision: 'denied', outcome: 'not_called', idempotencyKey: feeKey(third), latencyMs: 41 },
      third,
    ),
    {
      type: 'approval.requested',
      ...step('post-fees', third),
      approvalId: run.approvalId,
      actionHash: hash(`action-${run.runId}`),
      requiredRole: 'ops-approver',
      expiresAt: iso(run.startedAt + 4 * HOUR),
    },
    { type: 'run.parked', reason: 'approval', stepId: 'post-fees' },
  ];
}

/** After an approval: the third fee in the approved lane, a lost response reconciled from the ledger, the end. */
function afterApproval(run: ScriptedRun, by: UserId): Draft[] {
  const [first, second, third] = CONTAINERS;
  return [
    {
      type: 'approval.decided',
      ...step('post-fees', third),
      approvalId: run.approvalId,
      verdict: 'approve',
      decidedBy: by,
    },
    { type: 'run.resumed', stepId: 'post-fees' },
    tool(
      'post-fees',
      'tms___postCharge',
      'approved',
      { idempotencyKey: feeKey(third), ledgerState: 'COMMITTED', latencyMs: 231 },
      third,
    ),
    completed('post-fees', third, 'approved'),
    started('correct-weight', 'tool', first),
    // The sandbox TMS committed the change and dropped its response: the outcome is not known.
    tool(
      'correct-weight',
      'tms___correctWeight',
      'step',
      { outcome: 'unknown', idempotencyKey: weightKey(first), ledgerState: 'RESERVED', latencyMs: 10_000 },
      first,
    ),
    {
      type: 'step.retried',
      ...step('correct-weight', first),
      attempt: 2,
      cause: {
        code: 'upstream_timeout',
        message:
          'The TMS did not answer in time. The ledger entry is reserved, so the write is looked up, not repeated.',
      },
    },
    tool('correct-weight', 'tms___findChange', 'step', { latencyMs: 148 }, first),
    tool(
      'correct-weight',
      'tms___correctWeight',
      'step',
      { outcome: 'replayed', idempotencyKey: weightKey(first), ledgerState: 'COMMITTED', latencyMs: 12 },
      first,
    ),
    completed('correct-weight', first),
    ...[second, third].flatMap((container) => [
      started('correct-weight', 'tool', container),
      tool(
        'correct-weight',
        'tms___correctWeight',
        'step',
        { idempotencyKey: weightKey(container), ledgerState: 'COMMITTED', latencyMs: 244 },
        container,
      ),
      completed('correct-weight', container),
    ]),
    started('verify-booking', 'tool'),
    tool('verify-booking', 'tms___getShipment', 'step', { latencyMs: 205 }),
    completed('verify-booking'),
    started('notify-team', 'tool'),
    tool('notify-team', 'slack___postMessage', 'step', { latencyMs: 412 }),
    completed('notify-team'),
    started('notify-customer', 'tool'),
    tool('notify-customer', 'mail___sendEmail', 'step', { latencyMs: 530 }),
    completed('notify-customer'),
    { type: 'run.completed', costMicroUsd: 58_700, auditHash: hash(`audit-${run.runId}`) },
  ];
}

/** After a rejection: the two fees already posted are voided and the run fails. */
function afterRejection(run: ScriptedRun, by: UserId): Draft[] {
  const [first, second, third] = CONTAINERS;
  return [
    {
      type: 'approval.decided',
      ...step('post-fees', third),
      approvalId: run.approvalId,
      verdict: 'reject',
      decidedBy: by,
    },
    { type: 'run.resumed', stepId: 'post-fees' },
    {
      type: 'step.failed',
      ...step('post-fees', third),
      attempt: 1,
      error: { code: 'policy_denied', message: 'The third fee was not approved.' },
    },
    ...[second, first].flatMap((container) => [
      {
        type: 'compensation.started' as const,
        ...step('post-fees', container),
        tool: 'tms___voidCharge',
        idempotencyKey: `comp:${feeKey(container)}`,
      },
      {
        type: 'compensation.completed' as const,
        ...step('post-fees', container),
        tool: 'tms___voidCharge',
        outcome: 'succeeded',
      },
    ]),
    {
      type: 'run.failed',
      error: {
        code: 'policy_denied',
        message: 'A person rejected the third fee. The two fees already posted were voided.',
      },
      stepId: 'post-fees',
      costMicroUsd: 58_700,
    },
  ];
}

/** Every event of the run, with its time. Events after the park exist only once there is a decision. */
export function scriptEvents(run: ScriptedRun): RunEvent[] {
  const before = beforeDecision(run).map((draft, index) => ({
    draft,
    time: run.startedAt + index * run.tick,
  }));
  const { decision } = run;
  const after =
    decision === undefined
      ? []
      : (decision.verdict === 'approve'
          ? afterApproval(run, decision.by)
          : afterRejection(run, decision.by)
        ).map((draft, index) => ({ draft, time: decision.at + index * run.tick }));
  const { cancelled } = run;
  const planned = [...before, ...after];
  const timeline =
    cancelled === undefined
      ? planned
      : [
          ...planned.filter((entry) => entry.time <= cancelled.at),
          {
            draft: { type: 'run.cancelled', cancelledBy: cancelled.by, reason: cancelled.reason },
            time: cancelled.at,
          },
        ];
  return timeline.map(({ draft, time }, seq) =>
    RunEventSchema.parse({
      ...draft,
      tenantId: 'hanse',
      environment: 'test',
      runId: run.runId,
      seq,
      time: iso(time),
      traceId: `trace-${run.runId.slice(-6)}`,
    }),
  );
}

export const releasedEvents = (run: ScriptedRun, now: number) =>
  scriptEvents(run).filter((event) => new Date(event.time).getTime() <= now);

export function isFinal(events: readonly RunEvent[]): boolean {
  return events.some(
    (event) =>
      event.type === 'run.completed' || event.type === 'run.failed' || event.type === 'run.cancelled',
  );
}

export function runSummary(run: ScriptedRun, events: readonly RunEvent[]) {
  const last = events[events.length - 1];
  const ended = events.find(
    (event) =>
      event.type === 'run.completed' || event.type === 'run.failed' || event.type === 'run.cancelled',
  );
  const parked = events.findLast((event) => event.type === 'run.parked' || event.type === 'run.resumed');
  return RunSummarySchema.parse({
    runId: run.runId,
    tenantId: 'hanse',
    environment: 'test',
    workflow: 'manifest-discrepancy@1',
    status:
      ended?.type === 'run.completed'
        ? 'completed'
        : ended?.type === 'run.failed'
          ? 'failed'
          : ended?.type === 'run.cancelled'
            ? 'cancelled'
            : parked?.type === 'run.parked'
              ? 'parked'
              : events.length === 0
                ? 'queued'
                : 'running',
    initiator: run.initiator,
    triggerRef: `hanse/test/triggers/${run.runId}.json`,
    startedAt: iso(run.startedAt),
    ...(ended === undefined ? {} : { endedAt: ended.time }),
    costMicroUsd: events.reduce(
      (sum, event) => sum + (event.type === 'model.called' ? event.costMicroUsd : 0),
      0,
    ),
    lastSeq: last?.seq ?? 0,
  });
}

const stepKey = (event: { stepId: string; itemKey?: string | undefined }) =>
  `${event.stepId}|${event.itemKey ?? ''}`;

/** The step records and the trace, folded from the events the way the projector does. */
export function runSteps(events: readonly RunEvent[]) {
  const groups = new Map<string, RunEvent[]>();
  const runEvents: RunEvent[] = [];
  for (const event of events) {
    if ('stepId' in event && event.stepId !== undefined && !event.type.startsWith('run.')) {
      const key = stepKey({ stepId: event.stepId, itemKey: 'itemKey' in event ? event.itemKey : undefined });
      groups.set(key, [...(groups.get(key) ?? []), event]);
    } else {
      runEvents.push(event);
    }
  }
  const steps = [...groups.values()].flatMap((group) => {
    const first = group.find((event) => event.type === 'step.started');
    if (first === undefined) {
      return [];
    }
    const done = group.find((event) => event.type === 'step.completed');
    const failed = group.find((event) => event.type === 'step.failed');
    const waiting =
      group.some((event) => event.type === 'approval.requested') &&
      !group.some((event) => event.type === 'approval.decided');
    return [
      {
        step: StepRecordSchema.parse({
          runId: first.runId,
          stepId: first.stepId,
          ...(first.itemKey === undefined ? {} : { itemKey: first.itemKey }),
          kind: first.kind,
          attempt: group.some((event) => event.type === 'step.retried') ? 2 : 1,
          status:
            done !== undefined
              ? 'completed'
              : failed !== undefined
                ? 'failed'
                : waiting
                  ? 'waiting'
                  : 'running',
          ...(done?.port === undefined ? {} : { port: done.port }),
          startedAt: first.time,
          ...(done === undefined && failed === undefined ? {} : { endedAt: (done ?? failed)?.time }),
          costMicroUsd: group.reduce(
            (sum, event) => sum + (event.type === 'model.called' ? event.costMicroUsd : 0),
            0,
          ),
        }),
        events: group,
      },
    ];
  });
  return { steps, runEvents };
}

export function runTrace(run: ScriptedRun, events: readonly RunEvent[]) {
  return RunTraceSchema.parse({ run: runSummary(run, events), ...runSteps(events) });
}

export function runCost(run: ScriptedRun, events: readonly RunEvent[]) {
  const stepIds = [
    ...new Set(
      events.flatMap((event) => ('stepId' in event && event.type === 'step.started' ? [event.stepId] : [])),
    ),
  ];
  const steps = stepIds.map((stepId) => {
    const own = events.filter((event) => 'stepId' in event && event.stepId === stepId);
    const models = own.filter((event) => event.type === 'model.called');
    return {
      stepId,
      modelCalls: models.length,
      inputTokens: models.reduce((sum, event) => sum + event.inputTokens, 0),
      outputTokens: models.reduce((sum, event) => sum + event.outputTokens, 0),
      toolCalls: own.filter((event) => event.type === 'tool.called').length,
      costMicroUsd: models.reduce((sum, event) => sum + event.costMicroUsd, 0),
    };
  });
  return RunCostSchema.parse({
    runId: run.runId,
    totalMicroUsd: steps.reduce((sum, entry) => sum + entry.costMicroUsd, 0),
    steps,
  });
}

const euros = (minor: number) => `€${(minor / 100).toFixed(2)}`;

function policyFor(tool: string, lane: string, denied: boolean) {
  if (denied) {
    return POLICY.runLimit;
  }
  if (tool === 'tms___postCharge') {
    return lane === 'approved' ? POLICY.feeApproved : POLICY.feePerCall;
  }
  if (tool === 'tms___createException') {
    return POLICY.createException;
  }
  if (tool === 'tms___correctWeight') {
    return POLICY.correctWeight;
  }
  return tool.startsWith('tms___') ? POLICY.reads : POLICY.notify;
}

/** One decision record per tool call, as the policy engine's log would give them. */
export function decisionRecords(events: readonly RunEvent[]) {
  return events
    .filter((event) => event.type === 'tool.called')
    .map((event) => {
      const denied = event.decision === 'denied';
      return PolicyDecisionRecordSchema.parse({
        decisionId: `dec-${event.runId.slice(-4)}-${event.seq}`,
        tenantId: 'hanse',
        environment: 'test',
        runId: event.runId,
        stepId: event.stepId,
        tool: event.tool,
        lane: event.lane,
        effect: denied ? 'deny' : 'allow',
        source: 'policy_engine',
        policyIds: [policyFor(event.tool, event.lane, denied)],
        ...(denied
          ? {
              reason: `This fee would bring the run's total to ${euros(3 * FEE_MINOR)}. The limit without approval is ${euros(RUN_LIMIT_MINOR)}. The TMS holds two charges, not three.`,
            }
          : {}),
        sessionId: event.runId,
        decidedAt: event.time,
      });
    });
}

export function approvalRequest(run: ScriptedRun, events: readonly RunEvent[]) {
  const requested = events.find((event) => event.type === 'approval.requested');
  if (requested === undefined) {
    return undefined;
  }
  const decided = events.find((event) => event.type === 'approval.decided');
  const container = CONTAINERS[2];
  const approval = ApprovalRequestSchema.parse({
    approvalId: run.approvalId,
    tenantId: 'hanse',
    environment: 'test',
    runId: run.runId,
    stepId: 'post-fees',
    itemKey: container,
    origin: 'policy_denial',
    action: {
      tenantId: 'hanse',
      environment: 'test',
      tool: 'tms___postCharge',
      input: {
        reference: SHIPMENT,
        containerNo: container,
        chargeType: 'REWEIGH_FEE',
        amountMinor: FEE_MINOR,
        currency: 'EUR',
        idempotencyKey: feeKey(container),
      },
      idempotencyKey: feeKey(container),
      connectionId: TMS_CONNECTION,
    },
    actionRef: `hanse/test/runs/${run.runId}/actions/post-fees-${container}.json`,
    actionHash: requested.actionHash,
    summary: `Post re-weigh fee ${euros(FEE_MINOR)} for ${container} on ${SHIPMENT}`,
    reason: `Policy blocked this call: fees in one run may total up to ${euros(RUN_LIMIT_MINOR)} without approval, and this third fee would bring the total to ${euros(3 * FEE_MINOR)}. All three containers were measured over their declared weight, so the rule prescribes three fees.`,
    amount: { amountMinor: FEE_MINOR, currency: 'EUR' },
    evidenceRefs: [
      `hanse/test/runs/${run.runId}/steps/validate/output.json`,
      `hanse/test/runs/${run.runId}/steps/investigate/proposal.json`,
    ],
    requiredRole: 'ops-approver',
    limitAttr: 'approvalLimitMinor',
    escalateTo: 'finance-approver',
    state: decided === undefined ? 'pending' : decided.verdict === 'approve' ? 'approved' : 'rejected',
    requestedBy: run.initiator,
    authoredBy: USERS.ben,
    createdAt: requested.time,
    expiresAt: requested.expiresAt,
  });
  const decision =
    run.decision === undefined || decided === undefined
      ? undefined
      : ApprovalDecisionSchema.parse({
          approvalId: run.approvalId,
          verdict: run.decision.verdict,
          decidedBy: run.decision.by,
          reason: run.decision.reason,
          decidedAt: iso(run.decision.at),
          ...(run.decision.verdict === 'approve' ? { tokenNonce: 'Zml4dHVyZS1ub25jZS0wMDAwMDAwMQ' } : {}),
        });
  return { approval, decision };
}

export function auditVerification(run: ScriptedRun, events: readonly RunEvent[], now: number) {
  const auditHash = hash(`audit-${run.runId}`);
  return AuditVerificationSchema.parse({
    runId: run.runId,
    verified: true,
    recordCount: events.length,
    chainHash: auditHash,
    registryHash: auditHash,
    retainUntil: iso(run.startedAt + 400 * 24 * HOUR),
    verifiedAt: iso(now),
  });
}
