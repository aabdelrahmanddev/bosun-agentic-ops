import {
  ApprovalIdSchema,
  EnvironmentSchema,
  isPlatformError,
  JsonObjectSchema,
  OperatorTaskOutputSchema,
  RunExecutionInputSchema,
  RunIdSchema,
  type TenantId,
  TenantIdSchema,
  WorkflowNameSchema,
} from '@bosun/contracts';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { intColumn, type Sql } from '../../db/db.ts';
import type { Deps } from '../../deps.ts';
import { newId } from '../../lib/ids.ts';

/**
 * Cross-account calls are decided in a registry transaction and written to the outbox in that same
 * transaction; the relay makes the call afterwards, at once and then on a timer until it succeeds. A decision
 * can therefore never be lost between the database and AWS, and a call can be repeated safely because each one
 * is idempotent at the far end (an execution is named after its run, a task token answers once).
 */

export const OutboxPayloadSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('start_execution'),
    environment: EnvironmentSchema,
    runId: RunIdSchema,
    stateMachineVersionArn: z.string().min(1),
    input: RunExecutionInputSchema,
  }),
  z.object({
    kind: z.literal('stop_execution'),
    environment: EnvironmentSchema,
    runId: RunIdSchema,
    workflow: WorkflowNameSchema,
    cause: z.string().max(500),
  }),
  z.object({
    kind: z.literal('send_task_result'),
    environment: EnvironmentSchema,
    approvalId: ApprovalIdSchema,
    result: z.union([
      z.object({ success: JsonObjectSchema }),
      z.object({ failure: z.object({ error: z.string().min(1), cause: z.string() }) }),
    ]),
  }),
  z.object({
    kind: z.literal('send_operator_result'),
    environment: EnvironmentSchema,
    requestId: z.string().min(1),
    /** Always a success: every decision, `abandon` included, is an outcome the state machine branches on. */
    output: OperatorTaskOutputSchema,
  }),
]);
export type OutboxPayload = z.infer<typeof OutboxPayloadSchema>;

const MAX_ATTEMPTS = 8;

export async function enqueue(
  sql: Sql,
  tenantId: TenantId,
  payload: OutboxPayload,
  now: Date,
): Promise<string> {
  const outboxId = newId('obx', now);
  await sql.exec(
    `INSERT INTO outbox (tenant_id, outbox_id, kind, payload, status, next_attempt_at) VALUES ($1, $2, $3, $4, 'pending', $5)`,
    [tenantId, outboxId, payload.kind, JSON.stringify(payload), now.toISOString()],
  );
  return outboxId;
}

export class OutboxRelay {
  readonly #deps: Deps;
  readonly #log: FastifyBaseLogger;

  constructor(deps: Deps, log: FastifyBaseLogger) {
    this.#deps = deps;
    this.#log = log;
  }

  /**
   * Makes one pending call. The row stays locked for the call so that two tasks cannot make it twice at once;
   * a failure is recorded with the time of the next attempt.
   */
  async dispatch(tenantId: TenantId, outboxId: string, signal?: AbortSignal): Promise<void> {
    await this.#deps.db.tenant(tenantId, async (sql) => {
      const row = await sql.maybe(
        z.object({ payload: OutboxPayloadSchema, attempts: intColumn }),
        `SELECT payload, attempts FROM outbox WHERE outbox_id = $1 AND status = 'pending' FOR UPDATE SKIP LOCKED`,
        [outboxId],
      );
      if (row === undefined) return;
      try {
        await this.#call(sql, tenantId, row.payload, signal);
        await sql.exec(
          `UPDATE outbox SET status = 'done', done_at = now(), attempts = attempts + 1 WHERE outbox_id = $1`,
          [outboxId],
        );
      } catch (error) {
        const attempts = row.attempts + 1;
        const message = isPlatformError(error) ? `${error.code}: ${error.message}` : 'the call failed';
        this.#log.warn({ err: error, outboxId, kind: row.payload.kind, attempts }, 'outbox call failed');
        if (attempts >= MAX_ATTEMPTS) {
          await sql.exec(
            `UPDATE outbox SET status = 'failed', attempts = $2, last_error = $3 WHERE outbox_id = $1`,
            [outboxId, attempts, message],
          );
          if (row.payload.kind === 'start_execution') {
            // The run never started; say so instead of leaving it queued for ever.
            await sql.exec(
              `UPDATE runs SET status = 'failed', ended_at = now() WHERE run_id = $1 AND status = 'queued'`,
              [row.payload.runId],
            );
          }
          this.#log.error(
            { outboxId, kind: row.payload.kind },
            'outbox call abandoned after its last attempt',
          );
          return;
        }
        const delaySeconds = Math.min(300, 2 ** attempts);
        await sql.exec(
          `UPDATE outbox SET attempts = $2, last_error = $3, next_attempt_at = now() + ($4 || ' seconds')::interval
            WHERE outbox_id = $1`,
          [outboxId, attempts, message, String(delaySeconds)],
        );
      }
    });
  }

  async #call(
    sql: Sql,
    tenantId: TenantId,
    payload: OutboxPayload,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const executions = this.#deps.ports.executions;
    const scope = { tenantId, environment: payload.environment, ...(signal === undefined ? {} : { signal }) };
    switch (payload.kind) {
      case 'start_execution':
        await executions.start({
          ...scope,
          stateMachineVersionArn: payload.stateMachineVersionArn,
          runId: payload.runId,
          input: payload.input,
        });
        return;
      case 'stop_execution':
        await executions.stop({
          ...scope,
          runId: payload.runId,
          workflow: payload.workflow,
          cause: payload.cause,
        });
        return;
      case 'send_task_result': {
        // The task token stays in the approvals table; the outbox names the approval only.
        const { task_token: taskToken } = await sql.one(
          z.object({ task_token: z.string() }),
          'SELECT task_token FROM approvals WHERE approval_id = $1',
          [payload.approvalId],
        );
        await executions.sendTaskResult({ ...scope, taskToken, result: payload.result });
        return;
      }
      case 'send_operator_result': {
        // Read under the tenant's row-level security: a request id of another tenant finds no token.
        const { task_token: taskToken } = await sql.one(
          z.object({ task_token: z.string() }),
          'SELECT task_token FROM operator_requests WHERE request_id = $1',
          [payload.requestId],
        );
        await executions.sendTaskResult({ ...scope, taskToken, result: { success: payload.output } });
        return;
      }
    }
  }

  /** Makes every call that is due, across tenants. Run on a timer. */
  async drain(signal: AbortSignal): Promise<number> {
    // System access: the relay serves every tenant and must find the due calls before it knows whose they are.
    const due = await this.#deps.db.system((sql) =>
      sql.many(
        z.object({ tenant_id: TenantIdSchema, outbox_id: z.string() }),
        `SELECT tenant_id, outbox_id FROM outbox WHERE status = 'pending' AND next_attempt_at <= now()
          ORDER BY next_attempt_at LIMIT 25`,
      ),
    );
    for (const row of due) {
      if (signal.aborted) break;
      await this.dispatch(row.tenant_id, row.outbox_id, signal);
    }
    return due.length;
  }
}
