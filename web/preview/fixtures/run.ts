import {
  ApprovalDecisionSchema,
  ApprovalEvidenceSchema,
  type ApprovalId,
  ApprovalRequestSchema,
  AuditVerificationSchema,
  type OperatorDecision,
  OperatorDecisionSchema,
  type OperatorRequest,
  type OperatorRequestId,
  OperatorRequestSchema,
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

export type OperatorChoice = OperatorDecision['decision'];

/**
 * A run whose first weight correction cannot be settled: the TMS drops its response and the lookup times out
 * too, so the platform cannot establish whether the change was made and parks the run for an operator (§6.3).
 */
export interface OperatorPark {
  requestId: OperatorRequestId;
  /** An earlier request for the same park, replaced when a later attempt of the task sent a new token. */
  supersededId?: OperatorRequestId;
  /** The operator's answer. Until there is one, the run stays parked. */
  decision?: { value: OperatorChoice; at: number; by: UserId; reason: string };
}

/** One run of the demo's stage 7, replayed on a clock. */
export interface ScriptedRun {
  runId: RunId;
  approvalId: ApprovalId;
  startedAt: number;
  initiator: string;
  /** Milliseconds between two events. */
  tick: number;
  /** The approver's decision on the third fee. Until there is one, the run stays parked. */
  decision?: { verdict: 'approve' | 'reject'; at: number; by: UserId; reason?: string | undefined };
  /** Set when an operator stopped the run: nothing later in the script happens. */
  cancelled?: { at: number; by: UserId; reason: string };
  /** Set when the run parks for an operator after its approval, instead of settling the write by itself. */
  operator?: OperatorPark;
}

type Draft = { type: RunEvent['type'] } & Record<string, unknown>;

const feeKey = (container: string) => `biz:${hash(`fee-${container}`).slice(0, 24)}`;

const euros = (minor: number) => `€${(minor / 100).toFixed(2)}`;

/** The pack variant whose limit the scripted run meets: the €500 run limit, by its engine name (the pack id). */
export const RUN_LIMIT_VARIANT = 'variant_run_fee_limit_50000';

/** What the enforcement point says it refused, in plain language, on the third fee. Never the tool input. */
const THIRD_FEE_READING = `Fees in this run would total ${euros(3 * FEE_MINOR)}; the limit without approval is ${euros(RUN_LIMIT_MINOR)}.`;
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
      {
        decision: 'denied',
        determiningPolicies: [RUN_LIMIT_VARIANT],
        reading: THIRD_FEE_READING,
        outcome: 'not_called',
        idempotencyKey: feeKey(third),
        latencyMs: 41,
      },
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

/** The third fee in the approved lane, once a person approved it. */
function approvedThirdFee(run: ScriptedRun, by: UserId): Draft[] {
  const third = CONTAINERS[2];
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
  ];
}

/** The first weight correction: the sandbox TMS committed the change and dropped its response. */
function lostWeightResponse(): Draft[] {
  const first = CONTAINERS[0];
  return [
    started('correct-weight', 'tool', first),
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
  ];
}

/** Everything after the first weight correction settled: the other two, the check, the notices, the end. */
function remainingSteps(run: ScriptedRun): Draft[] {
  const [, second, third] = CONTAINERS;
  return [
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

/** The fees already posted, voided newest first, as a failed run compensates them. */
function voidFees(containers: readonly string[]): Draft[] {
  return containers.flatMap((container) => [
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
  ]);
}

/** After an approval: the third fee in the approved lane, a lost response reconciled from the ledger, the end. */
function afterApproval(run: ScriptedRun, by: UserId): Draft[] {
  const first = CONTAINERS[0];
  return [
    ...approvedThirdFee(run, by),
    ...lostWeightResponse(),
    tool('correct-weight', 'tms___findChange', 'step', { latencyMs: 148 }, first),
    tool(
      'correct-weight',
      'tms___correctWeight',
      'step',
      { outcome: 'replayed', idempotencyKey: weightKey(first), ledgerState: 'COMMITTED', latencyMs: 12 },
      first,
    ),
    completed('correct-weight', first),
    ...remainingSteps(run),
  ];
}

/** After an approval, on a run that parks: the lookup times out as well, so nobody can say whether it landed. */
function untilOperatorPark(run: ScriptedRun, by: UserId): Draft[] {
  return [
    ...approvedThirdFee(run, by),
    ...lostWeightResponse(),
    tool(
      'correct-weight',
      'tms___findChange',
      'step',
      { outcome: 'unknown', latencyMs: 10_000 },
      CONTAINERS[0],
    ),
    { type: 'run.parked', reason: 'operator', stepId: 'correct-weight' },
  ];
}

/** What the run does once an operator answered: the three branches of the compiled state machine. */
function afterOperator(run: ScriptedRun, choice: OperatorChoice): Draft[] {
  const [first, second, third] = CONTAINERS;
  const resumed: Draft = { type: 'run.resumed', stepId: 'correct-weight' };
  switch (choice) {
    case 'retry':
      return [
        resumed,
        tool(
          'correct-weight',
          'tms___correctWeight',
          'step',
          { idempotencyKey: weightKey(first), ledgerState: 'COMMITTED', latencyMs: 251 },
          first,
        ),
        completed('correct-weight', first),
        ...remainingSteps(run),
      ];
    case 'continue':
      return [resumed, completed('correct-weight', first), ...remainingSteps(run)];
    case 'abandon':
      return [
        resumed,
        {
          type: 'step.failed',
          ...step('correct-weight', first),
          attempt: 2,
          error: {
            code: 'tool_outcome_unknown',
            message:
              'An operator abandoned the run: whether the weight was corrected could not be established.',
          },
        },
        ...voidFees([third, second, first]),
        {
          type: 'run.failed',
          error: {
            code: 'tool_outcome_unknown',
            message: 'An operator abandoned the run. The three fees already posted were voided.',
          },
          stepId: 'correct-weight',
          costMicroUsd: 58_700,
        },
      ];
  }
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
    ...voidFees([second, first]),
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

/** The parts of the script and when each may start: a part after a park waits for the decision that ends it. */
function segments(run: ScriptedRun): { drafts: Draft[]; from: number }[] {
  const parts = [{ drafts: beforeDecision(run), from: run.startedAt }];
  const { decision, operator } = run;
  if (decision === undefined) {
    return parts;
  }
  if (decision.verdict === 'reject') {
    return [...parts, { drafts: afterRejection(run, decision.by), from: decision.at }];
  }
  if (operator === undefined) {
    return [...parts, { drafts: afterApproval(run, decision.by), from: decision.at }];
  }
  const parked = [...parts, { drafts: untilOperatorPark(run, decision.by), from: decision.at }];
  return operator.decision === undefined
    ? parked
    : [...parked, { drafts: afterOperator(run, operator.decision.value), from: operator.decision.at }];
}

/** Every event of the run, with its time. Events after a park exist only once there is a decision. */
export function scriptEvents(run: ScriptedRun): RunEvent[] {
  const planned: { draft: Draft; time: number }[] = [];
  for (const { drafts, from } of segments(run)) {
    // A part never starts before the one it follows has ended.
    const last = planned[planned.length - 1];
    const start = last === undefined ? from : Math.max(from, last.time + run.tick);
    planned.push(...drafts.map((draft, index) => ({ draft, time: start + index * run.tick })));
  }
  const { cancelled } = run;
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
        seq: event.seq,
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
          ...(run.decision.reason === undefined ? {} : { reason: run.decision.reason }),
          decidedAt: iso(run.decision.at),
          ...(run.decision.verdict === 'approve' ? { tokenNonce: 'Zml4dHVyZS1ub25jZS0wMDAwMDAwMQ' } : {}),
        });
  return { approval, decision };
}

/** How long after the first park a later attempt of the operator task parked again, with a new token. */
const REPARK_MS = 2 * 60_000;

/**
 * The operator requests of a run parked for an operator, as the registry lists them: the message without its
 * task token, a replaced earlier request when there is one, and the decision once an operator answered.
 */
export function operatorRequests(
  run: ScriptedRun,
  events: readonly RunEvent[],
): { request: OperatorRequest; decision?: OperatorDecision }[] {
  const park = run.operator;
  const parked = events.find((event) => event.type === 'run.parked' && event.reason === 'operator');
  if (park === undefined || parked === undefined) {
    return [];
  }
  const first = CONTAINERS[0];
  const at = new Date(parked.time).getTime();
  const fields = {
    tenantId: 'hanse',
    environment: 'test',
    runId: run.runId,
    stepId: 'correct-weight',
    itemKey: first,
    reason: 'outcome_unknown',
    tool: 'tms___correctWeight',
    idempotencyKey: weightKey(first),
    actionHash: hash(`weight-action-${run.runId}`),
    ledgerState: 'UNKNOWN',
  };
  const replaced =
    park.supersededId === undefined
      ? []
      : [
          {
            request: OperatorRequestSchema.parse({
              ...fields,
              requestId: park.supersededId,
              state: 'superseded',
              requestedAt: iso(at),
              createdAt: iso(at),
            }),
          },
        ];
  const askedAt = iso(park.supersededId === undefined ? at : at + REPARK_MS);
  const { decision } = park;
  return [
    ...replaced,
    {
      request: OperatorRequestSchema.parse({
        ...fields,
        requestId: park.requestId,
        state: decision === undefined ? 'open' : 'decided',
        requestedAt: askedAt,
        createdAt: askedAt,
      }),
      ...(decision === undefined
        ? {}
        : {
            decision: OperatorDecisionSchema.parse({
              requestId: park.requestId,
              decision: decision.value,
              decidedBy: decision.by,
              reason: decision.reason,
              decidedAt: iso(decision.at),
            }),
          }),
    },
  ];
}

/** The content of the evidence an approval request refers to, as `getApprovalEvidence` reads it. */
export function approvalEvidence(run: ScriptedRun) {
  const [first, second, third] = CONTAINERS;
  const content: Record<string, unknown> = {
    [`hanse/test/runs/${run.runId}/steps/validate/output.json`]: {
      shipment: SHIPMENT,
      tolerancePct: 5,
      discrepancies: [
        { containerNo: first, declaredKg: 6400, measuredKg: 7020, deviationPct: 9.7 },
        { containerNo: second, declaredKg: 5600, measuredKg: 6110, deviationPct: 9.1 },
        { containerNo: third, declaredKg: 6200, measuredKg: 6730, deviationPct: 8.5 },
      ],
    },
    [`hanse/test/runs/${run.runId}/steps/investigate/proposal.json`]: {
      finding: 'All three containers were weighed over their declared weight at the terminal weighbridge.',
      proposal: `Correct the three weights and post one re-weigh fee of ${euros(FEE_MINOR)} per container.`,
      rule: 'ont:ReweighFeeRule',
      ontologyVersion: 'hf-ontology@12',
    },
  };
  return Object.entries(content).map(([ref, value]) =>
    ApprovalEvidenceSchema.parse({
      ref,
      contentType: 'application/json',
      content: JSON.stringify(value, null, 2),
      truncated: false,
    }),
  );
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
