import {
  canonicalJson,
  type Environment,
  JsonValueSchema,
  type RunEvent,
  type RunEventOf,
  RunEventSchema,
  type RunId,
  type RunStatus,
  type RunSummary,
  RunSummarySchema,
  type RunTrace,
  RunTraceSchema,
  type StepRecord,
  StepRecordSchema,
  type TenantId,
} from '@bosun/contracts';
import type { z } from 'zod';
import { type Clock, isoNow } from './ports.ts';

/**
 * Run events (§11.1): building them with sequence numbers that grow, and folding a run's events into the
 * run summary and step records the registry shows. The fold is the projector's whole logic.
 *
 * The fold depends only on the set of events, not on the order or the number of times they were delivered:
 * events are ordered by sequence number and one is kept per number before anything is derived. A projector
 * can therefore re-fold whenever a batch arrives, and a redelivered or late event changes nothing it should not.
 *
 * A task that Step Functions runs again can also put an event again under a new number (D-038). The fold
 * takes such a copy as it comes: a step that completed stays completed, an attempt that ended takes no wait or
 * denial any more, the failure of an attempt that a later one replaced ends nothing, and a wait that is already
 * open opens nothing more.
 */

// --- Building ---------------------------------------------------------------------------------------

/** The atomic counter of a run's events in the tenant's step store. Each call answers a larger number. */
export interface SequenceSource {
  next(runId: RunId): Promise<number>;
}

export interface RunEventContext {
  readonly tenantId: TenantId;
  readonly environment: Environment;
  readonly runId: RunId;
  readonly traceId: string;
}

type EnvelopeField = 'tenantId' | 'environment' | 'runId' | 'seq' | 'time' | 'traceId';
type RunEventInput = z.input<typeof RunEventSchema>;
/**
 * An event without the fields the builder fills in: `{ type: 'step.started', stepId, kind, attempt }`.
 * It is the shape before validation, so ids may be plain strings: the builder parses every event it emits.
 */
export type RunEventBody = RunEventInput extends infer Event
  ? Event extends RunEventInput
    ? Omit<Event, EnvelopeField>
    : never
  : never;

export interface RunEventBuilder {
  /** Takes the next sequence number, stamps the time and validates the event. */
  build(body: RunEventBody): Promise<RunEvent>;
}

export function createRunEventBuilder(
  context: RunEventContext,
  clock: Clock,
  sequence: SequenceSource,
): RunEventBuilder {
  return {
    async build(body) {
      const seq = await sequence.next(context.runId);
      return RunEventSchema.parse({ ...body, ...context, seq, time: isoNow(clock) });
    },
  };
}

// --- Folding ----------------------------------------------------------------------------------------

/**
 * The events of one run in sequence order, one per sequence number. If two different events claim a number
 * (which the counter rules out), the one whose canonical JSON sorts first is kept, so the choice does not
 * depend on which arrived first.
 */
export function orderRunEvents(runId: RunId, events: readonly RunEvent[]): readonly RunEvent[] {
  const bySeq = new Map<number, { event: RunEvent; text: string }>();
  for (const event of events) {
    if (event.runId !== runId) continue;
    const text = canonicalJson(JsonValueSchema.parse(event));
    const held = bySeq.get(event.seq);
    if (held === undefined || text < held.text) bySeq.set(event.seq, { event, text });
  }
  return [...bySeq.values()].map((held) => held.event).sort((left, right) => left.seq - right.seq);
}

export interface RunProjection {
  /** `undefined` until the `run.started` event has arrived. */
  readonly run: RunSummary | undefined;
  /** In order of each step's first event. An element of a `foreach` has its own record. */
  readonly steps: readonly StepRecord[];
}

const FINAL_STATUSES: readonly RunStatus[] = ['completed', 'failed', 'cancelled'];

function stepKey(event: { stepId: string; itemKey?: string | undefined }): string {
  return `${event.stepId}\u0000${event.itemKey ?? ''}`;
}

type RunLevelEvent = Extract<RunEvent, { type: `run.${string}` }>;

/** True for the events of the run as a whole. A `run.parked` may name a step and still is one of them. */
function isRunLevel(event: RunEvent): event is RunLevelEvent {
  return event.type.startsWith('run.');
}

type MutableStep = { -readonly [Key in keyof StepRecord]: StepRecord[Key] };

function foldSteps(runId: RunId, events: readonly RunEvent[]): readonly StepRecord[] {
  const steps = new Map<string, MutableStep>();
  // A step's record in the step store is written once, by its first completion, and every later task of the
  // step answers from it without running again. An event of an attempt after that is a late copy, or one of
  // an attempt that started before the record was written: it changes nothing.
  const completed = new Set<string>();
  // The attempt of each step's latest `step.started`. Step Functions starts the next attempt once it stops
  // waiting for one, which can still be running and fail afterwards.
  const latestAttempt = new Map<string, number>();
  for (const event of events) {
    if (isRunLevel(event)) continue;
    const key = stepKey(event);
    if (event.type === 'step.started') {
      if (completed.has(key)) continue;
      latestAttempt.set(key, event.attempt);
      const earlier = steps.get(key);
      steps.set(key, {
        runId,
        stepId: event.stepId,
        ...(event.itemKey === undefined ? {} : { itemKey: event.itemKey }),
        kind: event.kind,
        attempt: Math.max(event.attempt, earlier?.attempt ?? 1),
        status: 'running',
        startedAt: earlier?.startedAt ?? event.time,
        costMicroUsd: earlier?.costMicroUsd ?? 0,
      });
      continue;
    }
    // Without its `step.started` a step has no kind and no start; it appears once that event arrives.
    const step = steps.get(key);
    if (step === undefined) continue;
    // Only a new attempt (`step.started`) opens an ended one again: a wait or a denial that arrives after the
    // end is a late copy of one the attempt already went through.
    const open = step.endedAt === undefined;
    switch (event.type) {
      case 'step.retried':
        if (completed.has(key)) break;
        step.attempt = Math.max(step.attempt, event.attempt);
        step.status = 'running';
        break;
      case 'step.completed':
        step.attempt = Math.max(step.attempt, event.attempt);
        if (completed.has(key)) break;
        completed.add(key);
        step.status = event.port === 'denied' ? 'denied' : 'completed';
        if (event.port !== undefined) step.port = event.port;
        if (event.outputRef !== undefined) step.outputRef = event.outputRef;
        step.endedAt = event.time;
        break;
      case 'step.failed':
        // The failure of an attempt that a later one replaced does not end the later one.
        if (completed.has(key) || event.attempt < (latestAttempt.get(key) ?? 0)) break;
        step.attempt = Math.max(step.attempt, event.attempt);
        step.status = 'failed';
        step.endedAt = event.time;
        break;
      case 'model.called':
        step.costMicroUsd += event.costMicroUsd;
        break;
      case 'tool.called':
        // A refused call inside an agent step is an observation for the agent, not the step's outcome.
        if (open && event.decision === 'denied' && step.kind === 'tool') step.status = 'denied';
        break;
      case 'approval.requested':
        if (open) step.status = 'waiting';
        break;
      case 'approval.decided':
        if (!open) break;
        step.status = event.verdict === 'approve' ? 'running' : 'denied';
        if (event.verdict === 'reject') step.endedAt = event.time;
        break;
      case 'approval.expired':
        if (open && event.escalatedTo === undefined) {
          step.status = 'failed';
          step.endedAt = event.time;
        }
        break;
      case 'compensation.completed':
        if (event.outcome === 'succeeded') step.status = 'compensated';
        break;
      case 'compensation.started':
      case 'context.queried':
        break;
    }
  }
  return [...steps.values()].map((step) => StepRecordSchema.parse(step));
}

/**
 * The name of a wait: its step and, inside a `foreach`, its element. The elements of a `Map` over reads or
 * agents run at once, so several waits can be open together; `run.resumed` ends the one of its own name.
 */
function waitKey(event: RunEventOf<'run.parked'> | RunEventOf<'run.resumed'>): string {
  return `${event.stepId ?? ''}\u0000${event.itemKey ?? ''}`;
}

function foldRun(events: readonly RunEvent[]): RunSummary | undefined {
  const started = events.find((event) => event.type === 'run.started');
  if (started === undefined || started.type !== 'run.started') return undefined;

  let status: RunStatus = 'running';
  let endedAt: string | undefined;
  let finalCost: number | undefined;
  let modelCost = 0;
  let lastSeq = started.seq;
  // The run is parked while any wait is open. A wait delivered twice is one wait, so a set, not a count.
  const openWaits = new Set<string>();
  for (const event of events) {
    lastSeq = Math.max(lastSeq, event.seq);
    if (event.type === 'model.called') modelCost += event.costMicroUsd;
    // A final status stays: an event that arrives with a higher number after the end cannot reopen the run.
    if (FINAL_STATUSES.includes(status)) continue;
    switch (event.type) {
      case 'run.parked':
        openWaits.add(waitKey(event));
        status = 'parked';
        break;
      case 'run.resumed':
        openWaits.delete(waitKey(event));
        status = openWaits.size > 0 ? 'parked' : 'running';
        break;
      case 'run.completed':
        status = 'completed';
        endedAt = event.time;
        finalCost = event.costMicroUsd;
        break;
      case 'run.failed':
        status = 'failed';
        endedAt = event.time;
        finalCost = event.costMicroUsd;
        break;
      case 'run.cancelled':
        status = 'cancelled';
        endedAt = event.time;
        break;
      default:
        break;
    }
  }
  return RunSummarySchema.parse({
    runId: started.runId,
    tenantId: started.tenantId,
    environment: started.environment,
    workflow: started.workflow,
    status,
    initiator: started.initiator,
    triggerRef: started.triggerRef,
    startedAt: started.time,
    ...(endedAt === undefined ? {} : { endedAt }),
    // The executor's own total closes the run; until then the model calls seen so far are the cost.
    costMicroUsd: finalCost ?? modelCost,
    lastSeq,
  });
}

/** Folds the events of one run into its summary and step records. Events of other runs are ignored. */
export function foldRunEvents(runId: RunId, events: readonly RunEvent[]): RunProjection {
  const ordered = orderRunEvents(runId, events);
  return { run: foldRun(ordered), steps: foldSteps(runId, ordered) };
}

/** The trace view of a run: each step with its events, and the events of the run as a whole. */
export function buildRunTrace(runId: RunId, events: readonly RunEvent[]): RunTrace | undefined {
  const ordered = orderRunEvents(runId, events);
  const { run, steps } = foldRunEvents(runId, ordered);
  if (run === undefined) return undefined;
  const ofStep = (event: RunEvent): string | undefined => (isRunLevel(event) ? undefined : stepKey(event));
  return RunTraceSchema.parse({
    run,
    runEvents: ordered.filter((event) => ofStep(event) === undefined),
    steps: steps.map((step) => ({
      step,
      events: ordered.filter((event) => ofStep(event) === stepKey(step)),
    })),
  });
}
