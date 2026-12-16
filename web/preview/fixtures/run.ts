import {
  ApprovalDecisionSchema,
  ApprovalEvidenceSchema,
  type ApprovalId,
  ApprovalRequestSchema,
  AuditVerificationSchema,
  DEFAULT_PORT,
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
  type RunStatus,
  RunSummarySchema,
  RunTraceSchema,
  type StepRecord,
  StepRecordSchema,
  TenantIdSchema,
  triggerObjectKey,
  type UserId,
} from '@bosun/contracts';
import {
  type Cargo,
  containersOf,
  FEE_MINOR,
  HOUR,
  hash,
  iso,
  MODELS,
  RUN_LIMIT_MINOR,
  TMS_CONNECTION,
  USERS,
} from './base.ts';
import { POLICY } from './policies.ts';

export type OperatorChoice = OperatorDecision['decision'];

/**
 * A run whose first weight correction cannot be settled: the TMS drops its response and the lookup fails on
 * every attempt, so the platform cannot establish whether the change was made and parks the run for an
 * operator (§6.3).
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
  /** The manifest the run works on: its own shipment, containers and amount of model reading. */
  cargo: Cargo;
  /** The approver's decision on the third fee. Until there is one, the run stays parked. */
  decision?: { verdict: 'approve' | 'reject'; at: number; by: UserId; reason?: string | undefined };
  /**
   * Set when an operator stopped the run: nothing later in the script happens. No event says so: the control
   * plane marks the run cancelled and stops its execution, and the executor emits nothing more.
   */
  cancelled?: { at: number; by: UserId; reason: string };
  /** Set when the run parks for an operator after its approval, instead of settling the write by itself. */
  operator?: OperatorPark;
}

/**
 * One event before the envelope is added. Every draft has the type, fields and order of what the executor
 * emits for the same moment (services/executor: `runToolStep`, `runAgentStep`, the approval, operator and
 * `wait_end` tasks, compensation and the closing task, D-038), so the preview shows the log a run produces.
 */
type Draft = { type: RunEvent['type'] } & Record<string, unknown>;

const HANSE = TenantIdSchema.parse('hanse');

const feeKey = (container: string) => `biz:${hash(`fee-${container}`).slice(0, 24)}`;

const euros = (minor: number) => `€${(minor / 100).toFixed(2)}`;

/** The version the scripted runs run: the one live in test. */
const RUN_WORKFLOW = 'manifest-discrepancy@2';

const weightKey = (container: string) => `biz:${hash(`weight-${container}`).slice(0, 24)}`;

/** Where the trigger's payload of a run is kept, as the control plane names it when it starts the run. */
const triggerRef = (run: ScriptedRun) => triggerObjectKey(HANSE, 'test', run.runId);

const step = (stepId: string, itemKey?: string) => (itemKey === undefined ? { stepId } : { stepId, itemKey });

/** The attempt counts from 1 again when an operator's retry enters the task anew. */
const started = (stepId: string, kind: string, itemKey?: string, attempt = 1): Draft => ({
  type: 'step.started',
  ...step(stepId, itemKey),
  kind,
  attempt,
});

/** A step leaving through a port, with the hash of the output the executor recorded for it. */
const completed = (
  run: ScriptedRun,
  stepId: string,
  options: { itemKey?: string; port?: string; attempt?: number } = {},
): Draft => ({
  type: 'step.completed',
  ...step(stepId, options.itemKey),
  attempt: options.attempt ?? 1,
  port: options.port ?? DEFAULT_PORT,
  outputHash: hash(`output-${run.runId}-${stepId}-${options.itemKey ?? ''}`),
});

/** What the executor reports while the outcome of a write is open, and once it gives up establishing it. */
const RECONCILE_REQUIRED = {
  code: 'reconcile_required',
  message: 'reconcile_required: The outcome of the write is not established yet.',
};
const OUTCOME_UNKNOWN = {
  code: 'tool_outcome_unknown',
  message: 'tool_outcome_unknown: the outcome of a write could not be established',
};

const failed = (
  stepId: string,
  itemKey: string,
  attempt: number,
  error: { code: string; message: string },
): Draft => ({ type: 'step.failed', ...step(stepId, itemKey), attempt, error });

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

/** The model calls of one run of the demo manifest, before scaling by the run's own `modelLoad`. */
const MODEL_CALLS = [
  { stepId: 'extract', role: 'extract', input: 3120, output: 412, cost: 2100 },
  { stepId: 'investigate', role: 'agent', input: 6840, output: 512, cost: 18_400 },
  { stepId: 'investigate', role: 'agent', input: 7910, output: 604, cost: 21_300 },
  { stepId: 'investigate', role: 'agent', input: 6120, output: 498, cost: 16_900 },
] as const;

const scaled = (value: number, cargo: Cargo) => Math.round(value * cargo.modelLoad);

/** Model call `index` of the run, its tokens and cost scaled to the run's manifest. */
const model = (run: ScriptedRun, index: number): Draft => {
  const call = MODEL_CALLS[index];
  if (call === undefined) {
    throw new Error(`No model call ${index} in the script`);
  }
  return {
    type: 'model.called',
    stepId: call.stepId,
    modelId: MODELS[call.role],
    modelRole: call.role,
    fallback: false,
    inputTokens: scaled(call.input, run.cargo),
    outputTokens: scaled(call.output, run.cargo),
    latencyMs: scaled(call.role === 'extract' ? 1840 : 4210, run.cargo),
    costMicroUsd: scaled(call.cost, run.cargo),
  };
};

/** What the run's model calls cost in all: the figure its last event reports, equal to the sum of the calls. */
const modelCost = (run: ScriptedRun) =>
  MODEL_CALLS.reduce((sum, call) => sum + scaled(call.cost, run.cargo), 0);

/** A write of a deterministic step that the ledger committed. */
const committed = (stepId: string, name: string, key: string, latencyMs: number, itemKey?: string) =>
  tool(stepId, name, 'step', { idempotencyKey: key, ledgerState: 'COMMITTED', latencyMs }, itemKey);

/**
 * Everything up to the moment the run parks: reads, the agent's work, two fees allowed, the third blocked. The
 * agent step reports its model calls and then its tool calls, once the session on the agent host has ended;
 * the denial names the policy engine, not a policy, as the executor records it.
 */
function beforeDecision(run: ScriptedRun): Draft[] {
  const [first, second, third] = containersOf(run.cargo);
  return [
    {
      type: 'run.started',
      workflow: RUN_WORKFLOW,
      bundleHash: hash('bundle'),
      initiator: run.initiator,
      persona: 'svc-ocean-import',
      triggerRef: triggerRef(run),
    },
    started('extract', 'agent'),
    model(run, 0),
    completed(run, 'extract'),
    started('booking', 'tool'),
    tool('booking', 'tms___getShipment', 'step', { latencyMs: 212 }),
    completed(run, 'booking'),
    started('validate', 'rule'),
    completed(run, 'validate', { port: 'discrepancy' }),
    started('investigate', 'agent'),
    model(run, 1),
    model(run, 2),
    model(run, 3),
    tool('investigate', 'tms___listContainerEvents', 'agent', { latencyMs: 164 }),
    tool('investigate', 'tms___createException', 'agent', {
      idempotencyKey: `agent:${hash(`exception-${run.runId}`)}`,
      latencyMs: 238,
    }),
    completed(run, 'investigate'),
    ...[first, second].flatMap((container) => [
      started('post-fees', 'tool', container),
      committed('post-fees', 'tms___postCharge', feeKey(container), 226, container),
      completed(run, 'post-fees', { itemKey: container }),
    ]),
    started('post-fees', 'tool', third),
    tool(
      'post-fees',
      'tms___postCharge',
      'step',
      {
        decision: 'denied',
        determiningPolicies: ['policy_engine'],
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
    // The approval task of an element of a `foreach` names the element, as the record of the wait's end does.
    { type: 'run.parked', reason: 'approval', ...step('post-fees', third) },
  ];
}

/** How the wait for the approval ended, as the `wait_end` task records it: the decision, then the resume. */
function approvalAnswered(run: ScriptedRun, verdict: 'approve' | 'reject', by: UserId): Draft[] {
  const third = containersOf(run.cargo)[2];
  return [
    {
      type: 'approval.decided',
      ...step('post-fees', third),
      approvalId: run.approvalId,
      verdict,
      decidedBy: by,
    },
    { type: 'run.resumed', ...step('post-fees', third) },
  ];
}

/** The third fee in the approved lane, once a person approved it: the step runs again on that lane. */
function approvedThirdFee(run: ScriptedRun, by: UserId): Draft[] {
  const third = containersOf(run.cargo)[2];
  return [
    ...approvalAnswered(run, 'approve', by),
    started('post-fees', 'tool', third),
    tool(
      'post-fees',
      'tms___postCharge',
      'approved',
      { idempotencyKey: feeKey(third), ledgerState: 'COMMITTED', latencyMs: 231 },
      third,
    ),
    completed(run, 'post-fees', { itemKey: third }),
  ];
}

/** A call of the first weight correction, under its one key: the ledger answers each attempt of it. */
const firstWeight = (run: ScriptedRun, rest: Record<string, unknown>) => {
  const first = containersOf(run.cargo)[0];
  return tool(
    'correct-weight',
    'tms___correctWeight',
    'step',
    { idempotencyKey: weightKey(first), ...rest },
    first,
  );
};

const lookup = (run: ScriptedRun, rest: Record<string, unknown>) =>
  tool('correct-weight', 'tms___findChange', 'step', rest, containersOf(run.cargo)[0]);

/**
 * The first weight correction: the sandbox TMS committed the change and dropped its response, so the attempt
 * fails with the write open. The next attempt meets the open entry in the ledger, looks the change up, finds
 * it, and settles the write from the recorded result without sending it again.
 */
function reconciledWeight(run: ScriptedRun): Draft[] {
  const first = containersOf(run.cargo)[0];
  return [
    started('correct-weight', 'tool', first),
    firstWeight(run, { outcome: 'unknown', latencyMs: 10_000 }),
    failed('correct-weight', first, 1, RECONCILE_REQUIRED),
    started('correct-weight', 'tool', first, 2),
    firstWeight(run, { outcome: 'unknown', latencyMs: 31 }),
    lookup(run, { latencyMs: 148 }),
    firstWeight(run, { outcome: 'replayed', ledgerState: 'COMMITTED', latencyMs: 12 }),
    completed(run, 'correct-weight', { itemKey: first, attempt: 2 }),
  ];
}

/** Everything after the first weight correction settled: the other two, the check, the notices, the end. */
function remainingSteps(run: ScriptedRun): Draft[] {
  const [, second, third] = containersOf(run.cargo);
  return [
    ...[second, third].flatMap((container) => [
      started('correct-weight', 'tool', container),
      committed('correct-weight', 'tms___correctWeight', weightKey(container), 244, container),
      completed(run, 'correct-weight', { itemKey: container }),
    ]),
    started('verify-booking', 'tool'),
    tool('verify-booking', 'tms___getShipment', 'step', { latencyMs: 205 }),
    completed(run, 'verify-booking'),
    // Writes without a key of their own: the platform's key is scoped to the run and the step.
    started('notify-team', 'tool'),
    committed(
      'notify-team',
      'slack___postMessage',
      `step:notify-team:${hash(`notify-team-${run.runId}`)}`,
      412,
    ),
    completed(run, 'notify-team'),
    started('notify-customer', 'tool'),
    committed(
      'notify-customer',
      'mail___sendEmail',
      `step:notify-customer:${hash(`notify-customer-${run.runId}`)}`,
      530,
    ),
    completed(run, 'notify-customer'),
    { type: 'run.completed', costMicroUsd: modelCost(run), auditHash: hash(`audit-${run.runId}`) },
  ];
}

/** The fees already posted, voided newest first, as the compensation chain undoes them through the gateway. */
function voidFees(containers: readonly string[]): Draft[] {
  return containers.flatMap((container) => [
    {
      type: 'compensation.started' as const,
      ...step('post-fees', container),
      tool: 'tms___voidCharge',
      idempotencyKey: `comp:${feeKey(container)}`,
    },
    committed('post-fees', 'tms___voidCharge', `comp:${feeKey(container)}`, 190, container),
    {
      type: 'compensation.completed' as const,
      ...step('post-fees', container),
      tool: 'tms___voidCharge',
      outcome: 'succeeded',
    },
  ]);
}

/** The closing task's account of a failed run: the error the state machine failed with, named by its code. */
const runFailed = (run: ScriptedRun, code: string, error: string): Draft => ({
  type: 'run.failed',
  error: { code, message: `The run failed (${error}).` },
  costMicroUsd: modelCost(run),
});

/** After an approval: the third fee in the approved lane, a lost response reconciled from the ledger, the end. */
function afterApproval(run: ScriptedRun, by: UserId): Draft[] {
  return [...approvedThirdFee(run, by), ...reconciledWeight(run), ...remainingSteps(run)];
}

/**
 * The operator task of the first weight correction parks the run, naming the element it waits for: the executor
 * emits this each time the task runs.
 */
const operatorPark = (run: ScriptedRun): Draft => ({
  type: 'run.parked',
  reason: 'operator',
  ...step('correct-weight', containersOf(run.cargo)[0]),
});

/**
 * After an approval, on a run that parks: the lookup fails on every attempt, so nobody can say whether the
 * change landed. The last attempt parks the write as unknown, and the operator task parks the run.
 */
function untilOperatorPark(run: ScriptedRun, by: UserId): Draft[] {
  const first = containersOf(run.cargo)[0];
  return [
    ...approvedThirdFee(run, by),
    started('correct-weight', 'tool', first),
    firstWeight(run, { outcome: 'unknown', latencyMs: 10_000 }),
    failed('correct-weight', first, 1, RECONCILE_REQUIRED),
    ...[2, 3, 4].flatMap((attempt) => [
      started('correct-weight', 'tool', first, attempt),
      firstWeight(run, { outcome: 'unknown', latencyMs: 31 }),
      lookup(run, { outcome: 'failed', latencyMs: 10_000 }),
      failed('correct-weight', first, attempt, attempt === 4 ? OUTCOME_UNKNOWN : RECONCILE_REQUIRED),
    ]),
    operatorPark(run),
  ];
}

/**
 * How long after the first park a later attempt of the operator task parked again. Step Functions retried the
 * task after its first attempt failed; the new attempt sent a new task token and emitted `run.parked` again,
 * as `parkForOperator` does on every attempt, and the control plane replaced the first request with its own.
 */
const REPARK_MS = 2 * 60_000;

/**
 * What the run does once an operator answered: the wait ends with `run.resumed` whatever the answer, then the
 * three branches of the compiled state machine. Continuing marks the step done and abandoning fails it; neither
 * emits an event of its own.
 */
function afterOperator(run: ScriptedRun, choice: OperatorChoice): Draft[] {
  const [first, second, third] = containersOf(run.cargo);
  const resumed: Draft = { type: 'run.resumed', ...step('correct-weight', first) };
  switch (choice) {
    case 'retry':
      return [
        resumed,
        started('correct-weight', 'tool', first),
        firstWeight(run, { outcome: 'unknown', latencyMs: 29 }),
        lookup(run, { latencyMs: 151 }),
        firstWeight(run, { outcome: 'replayed', ledgerState: 'COMMITTED', latencyMs: 12 }),
        completed(run, 'correct-weight', { itemKey: first }),
        ...remainingSteps(run),
      ];
    case 'continue':
      return [resumed, ...remainingSteps(run)];
    case 'abandon':
      return [
        resumed,
        ...voidFees([third, second, first]),
        runFailed(run, 'tool_outcome_unknown', 'Bosun.OutcomeUnknown'),
      ];
  }
}

/** After a rejection: the step fails without an event of its own, the two posted fees are voided, the run fails. */
function afterRejection(run: ScriptedRun, by: UserId): Draft[] {
  const [first, second] = containersOf(run.cargo);
  return [
    ...approvalAnswered(run, 'reject', by),
    ...voidFees([second, first]),
    runFailed(run, 'approval_invalid', 'Bosun.ApprovalRejected'),
  ];
}

/**
 * A part of the script: it starts at `from` (a decision that ends a park), or `after` the part it follows has
 * ended (a later attempt of a task).
 */
type Segment = { drafts: Draft[] } & ({ from: number } | { after: number });

/** The parts of the script and when each may start: a part after a park waits for the decision that ends it. */
function segments(run: ScriptedRun): Segment[] {
  const parts: Segment[] = [{ drafts: beforeDecision(run), from: run.startedAt }];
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
  const parked: Segment[] = [
    ...parts,
    { drafts: untilOperatorPark(run, decision.by), from: decision.at },
    // Nothing happens between the two parks: the second is the same park, delivered again.
    ...(operator.supersededId === undefined ? [] : [{ drafts: [operatorPark(run)], after: REPARK_MS }]),
  ];
  return operator.decision === undefined
    ? parked
    : [...parked, { drafts: afterOperator(run, operator.decision.value), from: operator.decision.at }];
}

/** Every event of the run, with its time. Events after a park exist only once there is a decision. */
export function scriptEvents(run: ScriptedRun): RunEvent[] {
  const planned: { draft: Draft; time: number }[] = [];
  for (const part of segments(run)) {
    // A part never starts before the one it follows has ended.
    const end = planned[planned.length - 1]?.time;
    const start =
      'after' in part
        ? (end ?? run.startedAt) + part.after
        : end === undefined
          ? part.from
          : Math.max(part.from, end + run.tick);
    planned.push(...part.drafts.map((draft, index) => ({ draft, time: start + index * run.tick })));
  }
  const { cancelled } = run;
  const timeline = cancelled === undefined ? planned : planned.filter((entry) => entry.time <= cancelled.at);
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

/** Whether the run is over: it ended by itself, or an operator cancelled it, which no event records. */
export function hasEnded(run: ScriptedRun, events: readonly RunEvent[]): boolean {
  return (
    run.cancelled !== undefined ||
    events.some((event) => event.type === 'run.completed' || event.type === 'run.failed')
  );
}

/**
 * The run's status as the registry holds it: the projector's fold (core `foldRun`), and a cancellation kept
 * whatever follows. The run is parked while any wait is open. A wait is named by its step and element, so a park
 * delivered again opens nothing more, and a resume ends its own wait only.
 */
function statusOf(run: ScriptedRun, events: readonly RunEvent[]): RunStatus {
  if (run.cancelled !== undefined) {
    return 'cancelled';
  }
  if (events.length === 0) {
    return 'queued';
  }
  const open = new Set<string>();
  for (const event of events) {
    if (event.type === 'run.completed') {
      return 'completed';
    }
    if (event.type === 'run.failed') {
      return 'failed';
    }
    if (event.type === 'run.parked' || event.type === 'run.resumed') {
      const wait = `${event.stepId ?? ''}|${event.itemKey ?? ''}`;
      if (event.type === 'run.parked') {
        open.add(wait);
      } else {
        open.delete(wait);
      }
    }
  }
  return open.size > 0 ? 'parked' : 'running';
}

export function runSummary(run: ScriptedRun, events: readonly RunEvent[]) {
  const last = events[events.length - 1];
  const ended = events.find((event) => event.type === 'run.completed' || event.type === 'run.failed');
  const endedAt = run.cancelled === undefined ? ended?.time : iso(run.cancelled.at);
  return RunSummarySchema.parse({
    runId: run.runId,
    tenantId: 'hanse',
    environment: 'test',
    workflow: RUN_WORKFLOW,
    status: statusOf(run, events),
    initiator: run.initiator,
    triggerRef: triggerRef(run),
    startedAt: iso(run.startedAt),
    ...(endedAt === undefined ? {} : { endedAt }),
    costMicroUsd: events.reduce(
      (sum, event) => sum + (event.type === 'model.called' ? event.costMicroUsd : 0),
      0,
    ),
    lastSeq: last?.seq ?? 0,
  });
}

type RunLevelEvent = Extract<RunEvent, { type: `run.${string}` }>;
type StepLevelEvent = Exclude<RunEvent, RunLevelEvent>;

const isRunLevel = (event: RunEvent): event is RunLevelEvent => event.type.startsWith('run.');

const stepKey = (event: { stepId: string; itemKey?: string | undefined }) =>
  `${event.stepId}|${event.itemKey ?? ''}`;

type MutableStep = { -readonly [Key in keyof StepRecord]: StepRecord[Key] };

/** One step's record after one more of its events, as the projector folds it (core `foldSteps`). */
function foldStep(step: MutableStep, event: Exclude<StepLevelEvent, { type: 'step.started' }>) {
  switch (event.type) {
    case 'step.retried':
      step.attempt = Math.max(step.attempt, event.attempt);
      step.status = 'running';
      break;
    case 'step.completed':
      step.attempt = Math.max(step.attempt, event.attempt);
      step.status = event.port === 'denied' ? 'denied' : 'completed';
      if (event.port !== undefined) {
        step.port = event.port;
      }
      step.endedAt = event.time;
      break;
    case 'step.failed':
      step.attempt = Math.max(step.attempt, event.attempt);
      step.status = 'failed';
      step.endedAt = event.time;
      break;
    case 'model.called':
      step.costMicroUsd += event.costMicroUsd;
      break;
    case 'tool.called':
      // A refused call inside an agent step is an observation for the agent, not the step's outcome.
      if (event.decision === 'denied' && step.kind === 'tool') {
        step.status = 'denied';
      }
      break;
    case 'approval.requested':
      step.status = 'waiting';
      break;
    case 'approval.decided':
      step.status = event.verdict === 'approve' ? 'running' : 'denied';
      if (event.verdict === 'reject') {
        step.endedAt = event.time;
      }
      break;
    case 'approval.expired':
      if (event.escalatedTo === undefined) {
        step.status = 'failed';
        step.endedAt = event.time;
      }
      break;
    case 'compensation.completed':
      if (event.outcome === 'succeeded') {
        step.status = 'compensated';
      }
      break;
    case 'compensation.started':
    case 'context.queried':
      break;
  }
}

/** The step records and the trace, folded from the events the way the projector does. */
export function runSteps(events: readonly RunEvent[]) {
  const records = new Map<string, { step: MutableStep; events: RunEvent[] }>();
  const runEvents: RunEvent[] = [];
  for (const event of events) {
    if (isRunLevel(event)) {
      runEvents.push(event);
      continue;
    }
    const key = stepKey(event);
    const held = records.get(key);
    if (event.type === 'step.started') {
      records.set(key, {
        step: {
          runId: event.runId,
          stepId: event.stepId,
          ...(event.itemKey === undefined ? {} : { itemKey: event.itemKey }),
          kind: event.kind,
          attempt: Math.max(event.attempt, held?.step.attempt ?? 1),
          status: 'running',
          startedAt: held?.step.startedAt ?? event.time,
          costMicroUsd: held?.step.costMicroUsd ?? 0,
        },
        events: [...(held?.events ?? []), event],
      });
      continue;
    }
    // Without its `step.started` a step has no kind and no start, so neither the record nor the trace shows it.
    if (held !== undefined) {
      foldStep(held.step, event);
      held.events.push(event);
    }
  }
  const steps = [...records.values()].map((record) => ({
    step: StepRecordSchema.parse(record.step),
    events: record.events,
  }));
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
  if (tool === 'tms___voidCharge') {
    return POLICY.voidCharge;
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
              reason: `This fee would bring the run's total to ${euros(3 * FEE_MINOR)}. The per-run limit without approval is ${euros(RUN_LIMIT_MINOR)}. The first two fees are posted; this third one was not.`,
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
  const container = containersOf(run.cargo)[2];
  const { shipment } = run.cargo;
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
        reference: shipment,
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
    summary: `Post re-weigh fee ${euros(FEE_MINOR)} for ${container} on ${shipment}`,
    reason: `Policy blocked this call. Per run, fees may total up to ${euros(RUN_LIMIT_MINOR)} without approval; this third fee would bring the run's total to ${euros(3 * FEE_MINOR)}. All three containers were measured over their declared weight, so the rule prescribes three fees.`,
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

/**
 * The operator requests of a run parked for an operator, as the registry lists them: one per park, the message
 * without its task token, asked when the park happened. Each later park replaces the request before it; the
 * latest carries the decision once an operator answered.
 */
export function operatorRequests(
  run: ScriptedRun,
  events: readonly RunEvent[],
): { request: OperatorRequest; decision?: OperatorDecision }[] {
  const park = run.operator;
  if (park === undefined) {
    return [];
  }
  const ids = park.supersededId === undefined ? [park.requestId] : [park.supersededId, park.requestId];
  const parks = events
    .filter((event) => event.type === 'run.parked' && event.reason === 'operator')
    .slice(0, ids.length);
  const first = containersOf(run.cargo)[0];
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
  const { decision } = park;
  return parks.flatMap((parked, index) => {
    const requestId = ids[index];
    if (requestId === undefined) {
      return [];
    }
    const latest = index === parks.length - 1;
    const decided = latest ? decision : undefined;
    return [
      {
        request: OperatorRequestSchema.parse({
          ...fields,
          requestId,
          state: !latest ? 'superseded' : decided === undefined ? 'open' : 'decided',
          requestedAt: parked.time,
          createdAt: parked.time,
        }),
        ...(decided === undefined
          ? {}
          : {
              decision: OperatorDecisionSchema.parse({
                requestId,
                decision: decided.value,
                decidedBy: decided.by,
                reason: decided.reason,
                decidedAt: iso(decided.at),
              }),
            }),
      },
    ];
  });
}

/** The content of the evidence an approval request refers to, as `getApprovalEvidence` reads it. */
export function approvalEvidence(run: ScriptedRun) {
  const content: Record<string, unknown> = {
    [`hanse/test/runs/${run.runId}/steps/validate/output.json`]: {
      shipment: run.cargo.shipment,
      tolerancePct: 5,
      discrepancies: run.cargo.weighings.map((entry) => ({
        ...entry,
        deviationPct: Math.round(((entry.measuredKg - entry.declaredKg) / entry.declaredKg) * 1000) / 10,
      })),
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
