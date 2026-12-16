import { type ParkReason, type RunEvent, RunEventSchema } from '@bosun/contracts';
import type { RunEventsBatch } from '../src/lib/platform.ts';

/**
 * Builders for run events in the contract's shape, for unit tests of the runner's folding and following.
 * Every event is parsed by the contract's schema, so a test cannot feed the runner something the platform
 * could never send. These describe platform events only; there is no model output here.
 */

export const RUN_ID = 'run_01JF0000000000000000000000';

function base(seq: number, stepId = 'extract') {
  return {
    tenantId: 'hanse',
    environment: 'test',
    runId: RUN_ID,
    seq,
    time: `2026-12-13T10:00:${String(seq % 60).padStart(2, '0')}.000Z`,
    traceId: '1-6760a1b2-0123456789abcdef01234567',
    stepId,
  };
}

export function stepStarted(seq: number, stepId = 'extract'): RunEvent {
  return RunEventSchema.parse({ ...base(seq, stepId), type: 'step.started', kind: 'agent', attempt: 1 });
}

export function modelCalled(seq: number, modelId: string, stepId = 'extract', fallback = false): RunEvent {
  return RunEventSchema.parse({
    ...base(seq, stepId),
    type: 'model.called',
    modelId,
    modelRole: 'extract',
    fallback,
    inputTokens: 1200,
    outputTokens: 300,
    latencyMs: 2100,
    costMicroUsd: 1500,
  });
}

export interface ToolCallFields {
  readonly tool: string;
  readonly lane: 'agent' | 'step' | 'approved';
  readonly decision: 'allowed' | 'denied';
  readonly outcome: 'succeeded' | 'failed' | 'replayed' | 'unknown' | 'not_called';
  readonly stepId?: string;
  readonly idempotencyKey?: string;
  readonly ledgerState?: 'RESERVED' | 'COMMITTED' | 'FAILED_DEFINITE' | 'UNKNOWN';
  readonly determiningPolicies?: string[];
  readonly reading?: string;
}

export function toolCalled(seq: number, fields: ToolCallFields): RunEvent {
  const { stepId, ...rest } = fields;
  return RunEventSchema.parse({ ...base(seq, stepId), type: 'tool.called', latencyMs: 180, ...rest });
}

export function approvalRequested(seq: number, approvalId: string): RunEvent {
  return RunEventSchema.parse({
    ...base(seq, 'post-fee'),
    type: 'approval.requested',
    approvalId,
    actionHash: 'a'.repeat(64),
    requiredRole: 'ops-approver',
    expiresAt: '2026-12-13T14:00:00.000Z',
  });
}

export function runCompleted(seq: number, costMicroUsd = 42_000): RunEvent {
  const { stepId: _stepId, ...runBase } = base(seq);
  return RunEventSchema.parse({ ...runBase, type: 'run.completed', costMicroUsd });
}

/** The wait a `run.parked` or `run.resumed` names: its step and, inside a `foreach`, its element. */
export interface WaitName {
  readonly stepId?: string;
  readonly itemKey?: string;
}

export function runParked(seq: number, reason: ParkReason, wait: WaitName = {}): RunEvent {
  const { stepId: _stepId, ...runBase } = base(seq);
  return RunEventSchema.parse({ ...runBase, type: 'run.parked', reason, ...wait });
}

export function runResumed(seq: number, wait: WaitName = {}): RunEvent {
  const { stepId: _stepId, ...runBase } = base(seq);
  return RunEventSchema.parse({ ...runBase, type: 'run.resumed', ...wait });
}

export function batch(events: readonly RunEvent[], complete = false): RunEventsBatch {
  const lastSeq = events.reduce((highest, event) => Math.max(highest, event.seq), -1);
  return { events: [...events], lastSeq, complete };
}
