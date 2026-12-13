import {
  auditObjectPrefix,
  PolicyIdSchema,
  type RunEvent,
  type RunEventEnvelope,
  RunEventEnvelopeSchema,
  stateMachineName,
  TenantIdSchema,
  WorkflowNameSchema,
} from '@bosun/contracts';
import { foldRunEvents, orderRunEvents } from '@bosun/core';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import type { Sql } from '../../db/db.ts';
import type { Deps } from '../../deps.ts';
import type { QueueMessage } from '../../ports/aws.ts';
import { indexRecordedCalls } from '../policies/recordings.ts';
import { policyIdsBySource } from '../policies/repository.ts';
import { findRun, runEvents } from './repository.ts';

/** The events that end a run, on which its recorded calls are indexed for replay. */
const RUN_ENDS: ReadonlySet<RunEvent['type']> = new Set(['run.completed', 'run.failed', 'run.cancelled']);

/**
 * Folds run events from the queue into the registry: the event itself (append-only, once per sequence number),
 * then the run, its steps and its policy decisions, recomputed from all events of the run. Recomputing makes the
 * projection independent of delivery order and of duplicates. A message is deleted only when it was applied;
 * anything else stays on the queue, is redelivered, and after the redrive limit lands in the dead-letter queue.
 */
export class RunProjector {
  readonly #deps: Deps;
  readonly #log: FastifyBaseLogger;

  constructor(deps: Deps, log: FastifyBaseLogger) {
    this.#deps = deps;
    this.#log = log;
  }

  /** True when the message may be deleted. */
  async handle(message: QueueMessage): Promise<boolean> {
    let envelope: RunEventEnvelope;
    try {
      envelope = RunEventEnvelopeSchema.parse(JSON.parse(message.body));
    } catch {
      this.#log.warn(
        { messageId: message.id, receiveCount: message.receiveCount },
        'run event message is malformed',
      );
      return false;
    }
    return this.apply(envelope);
  }

  async apply(envelope: RunEventEnvelope): Promise<boolean> {
    const event = envelope.detail;
    // System access: an event names its run; only the registry knows which tenant the run belongs to.
    const owner = await this.#deps.db.system((sql) =>
      sql.maybe(
        z.object({ tenant_id: TenantIdSchema, environment: z.string(), workflow: z.string() }),
        'SELECT tenant_id, environment, workflow FROM runs WHERE run_id = $1',
        [event.runId],
      ),
    );
    if (owner === undefined) {
      this.#log.warn(
        { runId: event.runId, seq: event.seq },
        'run event for a run the registry does not know',
      );
      return false;
    }
    const expectedMachine = stateMachineName(
      this.#deps.settings.stage,
      owner.tenant_id,
      z.enum(['test', 'prod']).parse(owner.environment),
      WorkflowNameSchema.parse(owner.workflow),
    );
    const machines = envelope.resources.filter(
      (resource) => resource.includes(':stateMachine:') || resource.includes(':execution:'),
    );
    const foreignMachine = machines.some((resource) => !resource.includes(`:${expectedMachine}`));
    if (
      event.tenantId !== owner.tenant_id ||
      event.environment !== owner.environment ||
      envelope.account !== this.#deps.settings.poolAccountId ||
      foreignMachine
    ) {
      // Always a deny and an alarm: an event must never be applied to another tenant's run.
      this.#log.error(
        { code: 'isolation_violation', runId: event.runId, seq: event.seq, claimed: event.tenantId },
        'run event does not belong to the run it names',
      );
      return false;
    }
    await this.#deps.db.tenant(owner.tenant_id, (sql) => this.#project(sql, event));
    if (RUN_ENDS.has(event.type)) {
      // The run's calls are all recorded by the time it ends: the interceptors write each record before the
      // gateway answers. Indexing lists them with the tenant's reader session, outside the transaction above.
      try {
        await indexRecordedCalls(this.#deps, {
          tenantId: owner.tenant_id,
          environment: event.environment,
          runId: event.runId,
        });
      } catch (error) {
        // The projection is applied; the message stays for redelivery, which projects again (idempotent) and
        // retries the index. A run whose calls cannot be indexed is left out of replays, nothing else.
        this.#log.warn(
          {
            code: 'recorded_calls_not_indexed',
            runId: event.runId,
            error: error instanceof Error ? error.name : 'unknown',
          },
          'recorded calls of an ended run not indexed',
        );
        return false;
      }
    }
    return true;
  }

  async #project(sql: Sql, event: RunEvent): Promise<void> {
    await sql.exec(
      `INSERT INTO run_events (tenant_id, run_id, seq, type, event) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (run_id, seq) DO NOTHING`,
      [event.tenantId, event.runId, event.seq, event.type, JSON.stringify(event)],
    );
    const run = await findRun(sql, event.runId, true);
    if (run === undefined) return;
    const events = orderRunEvents(event.runId, await runEvents(sql, event.runId));
    const projection = foldRunEvents(event.runId, events);
    const lastSeq = events.reduce((max, candidate) => Math.max(max, candidate.seq), 0);
    if (projection.run !== undefined) {
      // A run the control plane cancelled stays cancelled whatever the execution reports while it stops.
      const status = run.status === 'cancelled' ? run.status : projection.run.status;
      await sql.exec(
        `UPDATE runs SET status = $2, ended_at = $3, cost_micro_usd = $4, last_seq = $5 WHERE run_id = $1`,
        [event.runId, status, projection.run.endedAt ?? run.ended_at, projection.run.costMicroUsd, lastSeq],
      );
    } else {
      await sql.exec('UPDATE runs SET last_seq = $2 WHERE run_id = $1', [event.runId, lastSeq]);
    }
    for (const [ordinal, step] of projection.steps.entries()) {
      await sql.exec(
        `INSERT INTO steps (tenant_id, run_id, step_key, ordinal, record) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (run_id, step_key) DO UPDATE SET ordinal = EXCLUDED.ordinal, record = EXCLUDED.record`,
        [event.tenantId, event.runId, `${step.stepId}#${step.itemKey ?? ''}`, ordinal, JSON.stringify(step)],
      );
    }
    const toolCalls = events.filter((candidate) => candidate.type === 'tool.called');
    const names = toolCalls.flatMap((call) => call.determiningPolicies ?? []);
    const registryIds = await policyIdsBySource(sql, names);
    for (const call of toolCalls) {
      const policyIds = (call.determiningPolicies ?? []).flatMap((name) => {
        const id = registryIds.get(name) ?? name;
        return PolicyIdSchema.safeParse(id).success ? [id] : [];
      });
      const denied = call.decision === 'denied';
      await sql.exec(
        `INSERT INTO policy_decisions (tenant_id, decision_id, run_id, environment, step_id, tool, lane, effect, source,
                                       policy_ids, reason, session_id, seq, decided_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (decision_id) DO NOTHING`,
        [
          call.tenantId,
          `dec_${call.runId}_${call.seq}`,
          call.runId,
          call.environment,
          call.stepId,
          call.tool,
          call.lane,
          denied ? 'deny' : 'allow',
          // A denial no engine policy determined came from the interceptor (limits, approvals, ledger).
          denied && (call.determiningPolicies ?? []).length === 0 ? 'interceptor' : 'policy_engine',
          policyIds,
          call.reading ?? null,
          call.runId,
          call.seq,
          call.time,
        ],
      );
    }
    const completed = events.find((candidate) => candidate.type === 'run.completed');
    if (completed?.type === 'run.completed' && completed.auditHash !== undefined) {
      await sql.exec(
        `INSERT INTO audit_pointers (tenant_id, run_id, environment, object_prefix, final_hash) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (run_id) DO NOTHING`,
        [
          completed.tenantId,
          completed.runId,
          completed.environment,
          auditObjectPrefix(completed.tenantId, completed.environment, completed.runId),
          completed.auditHash,
        ],
      );
      await sql.exec('UPDATE runs SET audit_hash = $2 WHERE run_id = $1', [
        completed.runId,
        completed.auditHash,
      ]);
    }
  }
}
