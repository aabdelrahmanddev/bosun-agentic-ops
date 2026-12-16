import {
  type ApprovalRequestMessage,
  ApprovalRequestMessageSchema,
  type AuditRecord,
  auditObjectKey,
  type Environment,
  type RunEvent,
  type RunEventEnvelope,
  RunEventEnvelopeSchema,
  RunEventSchema,
  RunIdSchema,
  TenantIdSchema,
} from '@bosun/contracts';
import { appendRecord } from '@bosun/core';
import type { FakeObjects } from './fakes.ts';
import { POOL } from './fakes.ts';

/**
 * Run events as the executor emits them, for feeding the projector in tests. Every event is parsed with the
 * contract, so a test cannot build an event the executor could not send.
 */
export class RunScript {
  readonly tenantId: string;
  readonly environment: Environment;
  readonly runId: string;
  #seq = 0;
  #time: number;

  constructor(tenantId: string, environment: Environment, runId: string, start = Date.now()) {
    this.tenantId = tenantId;
    this.environment = environment;
    this.runId = runId;
    this.#time = start;
  }

  event(body: Record<string, unknown>): RunEvent {
    this.#time += 1000;
    return RunEventSchema.parse({
      tenantId: this.tenantId,
      environment: this.environment,
      runId: this.runId,
      seq: this.#seq++,
      time: new Date(this.#time).toISOString(),
      traceId: 'trace-test',
      ...body,
    });
  }

  /** A complete run of two steps: an extraction, a fee post that is allowed and one that the variant denies. */
  happyPath(workflowRef: string, bundleHash: string, auditHash?: string): RunEvent[] {
    return [
      this.event({
        type: 'run.started',
        workflow: workflowRef,
        bundleHash,
        initiator: 'hook:test',
        persona: 'svc-ocean-import',
        triggerRef: 'trigger',
      }),
      this.event({ type: 'step.started', stepId: 'extract', kind: 'agent', attempt: 1 }),
      this.event({
        type: 'model.called',
        stepId: 'extract',
        modelId: 'test.extract-model',
        modelRole: 'extract',
        fallback: false,
        inputTokens: 1200,
        outputTokens: 300,
        latencyMs: 900,
        costMicroUsd: 4200,
      }),
      this.event({ type: 'step.completed', stepId: 'extract', attempt: 1 }),
      this.event({ type: 'step.started', stepId: 'post-fee', kind: 'tool', attempt: 1 }),
      this.event({
        type: 'tool.called',
        stepId: 'post-fee',
        tool: 'tms___postCharge',
        lane: 'step',
        decision: 'allowed',
        determiningPolicies: ['permit_post_charge'],
        outcome: 'succeeded',
        latencyMs: 80,
      }),
      this.event({
        type: 'tool.called',
        stepId: 'post-fee',
        tool: 'tms___postCharge',
        lane: 'step',
        decision: 'denied',
        determiningPolicies: ['variant_run_fee_limit_50000'],
        reading: 'Fees in one run may add up to EUR 500.',
        outcome: 'not_called',
        latencyMs: 40,
      }),
      this.event({ type: 'step.completed', stepId: 'post-fee', attempt: 1 }),
      this.event({
        type: 'run.completed',
        costMicroUsd: 4200,
        ...(auditHash === undefined ? {} : { auditHash }),
      }),
    ];
  }
}

export function envelope(
  event: RunEvent,
  overrides: Partial<Pick<RunEventEnvelope, 'account' | 'resources'>> = {},
): RunEventEnvelope {
  return RunEventEnvelopeSchema.parse({
    id: `evt-${event.runId}-${event.seq}`,
    source: 'bosun.run',
    'detail-type': 'Bosun Run Event',
    account: overrides.account ?? POOL,
    region: 'eu-central-1',
    time: event.time,
    resources: overrides.resources ?? [],
    detail: event,
  });
}

export function queueMessage(body: unknown, id = 'm-1') {
  return { id, body: JSON.stringify(body), receiptHandle: `rh-${id}`, receiveCount: 1 };
}

/** Writes a valid audit chain of a run to the fake bucket; returns the final hash. */
export function writeAuditChain(
  objects: FakeObjects,
  tenantId: string,
  environment: Environment,
  runId: string,
  count: number,
): string {
  let previous: AuditRecord | undefined;
  for (let index = 0; index < count; index += 1) {
    const record = appendRecord(previous, {
      tenantId: TenantIdSchema.parse(tenantId),
      environment,
      runId: RunIdSchema.parse(runId),
      time: new Date(Date.UTC(2026, 11, 13, 9, index)).toISOString(),
      type: index === 0 ? 'run.started' : 'tool.called',
      body: { index },
    });
    objects.put(
      auditObjectKey(record.tenantId, environment, record.runId, index),
      JSON.stringify(record),
      'application/json',
      '2033-12-13T00:00:00.000Z',
    );
    previous = record;
  }
  if (previous === undefined) throw new Error('empty chain');
  return previous.hash;
}

/** An approval request as the executor sends it for a denied fee post. */
export function approvalMessage(fields: {
  tenantId: string;
  environment: Environment;
  runId: string;
  approvalId: string;
  authoredBy: string;
  requestedBy: string;
  amountMinor: number;
  expiresAt: string;
  escalateTo?: string;
}): ApprovalRequestMessage {
  return ApprovalRequestMessageSchema.parse({
    approvalId: fields.approvalId,
    tenantId: fields.tenantId,
    environment: fields.environment,
    runId: fields.runId,
    stepId: 'post-fee',
    origin: 'policy_denial',
    actionRef: `${fields.tenantId}/${fields.environment}/payloads/${fields.runId}/action.json`,
    actionHash: 'a'.repeat(64),
    summary: `Post a re-weigh fee of EUR ${fields.amountMinor / 100} on HF-SEA-10023`,
    reason: 'The fees of this run would exceed EUR 500.',
    amount: { amountMinor: fields.amountMinor, currency: 'EUR' },
    evidenceRefs: [
      `${fields.tenantId}/${fields.environment}/payloads/${fields.runId}/evidence.json`,
      'northwind/test/secret.json',
    ],
    requiredRole: 'ops-approver',
    limitAttr: 'approvalLimitMinor',
    ...(fields.escalateTo === undefined ? {} : { escalateTo: fields.escalateTo }),
    requestedBy: fields.requestedBy,
    authoredBy: fields.authoredBy,
    expiresAt: fields.expiresAt,
    taskToken: 'task-token-secret',
  });
}
