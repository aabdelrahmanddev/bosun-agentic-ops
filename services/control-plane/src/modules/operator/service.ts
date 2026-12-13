import { createHash } from 'node:crypto';
import {
  type DecideOperatorRequestSchema,
  type OperatorDecision,
  OperatorDecisionSchema,
  type OperatorRequest,
  type OperatorRequestDetailResponseSchema,
  type OperatorRequestId,
  OperatorRequestMessageSchema,
  OperatorRequestSchema,
  type OperatorRequestState,
  OperatorRequestStateSchema,
  type OperatorRequestSummary,
  OperatorRequestSummarySchema,
  OperatorTaskOutputSchema,
  PLATFORM_ROLES,
  PlatformError,
  type RunId,
  type RunStatus,
  RunStatusSchema,
  TenantIdSchema,
} from '@bosun/contracts';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { isoColumn, type Sql } from '../../db/db.ts';
import type { Deps } from '../../deps.ts';
import type { AuthContext } from '../../http/auth.ts';
import { recordAudit } from '../../lib/audit.ts';
import { newId } from '../../lib/ids.ts';
import type { QueueMessage } from '../../ports/aws.ts';
import { conflict, invalid, notFound, safeJson } from '../common.ts';
import { enqueue, type OutboxRelay } from '../runs/outbox.ts';

/**
 * Operator requests (§6.3, §6.9). The executor parks a run for a person when a denied call's step escalates, or
 * when a write's outcome stays unknown on its last attempt, and puts `OperatorRequestMessage` with the Step
 * Functions task token on the request queue it shares with approval requests. This module records the request
 * under the tenant's row-level security, shows it to the tenant's operators and owners, and sends the decision
 * back with `SendTaskSuccess` through the outbox, as `OperatorTaskOutput`:
 * - `retry`: run the step's call again (the policy changed, or the write was established as not applied);
 * - `continue`: the write was established as applied, or the denied step is skipped; go on with the next step;
 * - `abandon`: fail the step, which fails the run and compensates.
 * The compiled state machine (`emitOperatorPark` in `libs/core/src/asl.ts`) branches on exactly these values.
 *
 * Unlike an approval, a decision mints no token and lets no write past a policy: `retry` goes through the gateway
 * again with every check, so the role check here is the authorisation, and the reason is always required.
 */

export type OperatorRequestDetail = z.infer<typeof OperatorRequestDetailResponseSchema>;

/** The roles that see and answer operator requests: `operator` watches runs and reconciles; `owner` may do all. */
const DECIDERS: readonly string[] = [PLATFORM_ROLES.owner, PLATFORM_ROLES.operator];

const FINAL_RUN_STATES: readonly RunStatus[] = ['completed', 'failed', 'cancelled'];

/** What the `record` column holds: the request without its state, which has a column of its own. */
const StoredRequestSchema = OperatorRequestSchema.omit({ state: true });

const RequestRow = z.object({ record: StoredRequestSchema, state: OperatorRequestStateSchema });
const DecisionRow = z.object({
  request_id: z.string(),
  decision: z.string(),
  decided_by: z.string(),
  reason: z.string(),
  decided_at: isoColumn,
});

export class OperatorRequestsService {
  readonly #deps: Deps;
  readonly #relay: OutboxRelay;
  readonly #log: FastifyBaseLogger;

  constructor(deps: Deps, relay: OutboxRelay, log: FastifyBaseLogger) {
    this.#deps = deps;
    this.#relay = relay;
    this.#log = log;
  }

  // --- Intake ----------------------------------------------------------------------------------------

  /**
   * Records an operator request from the queue. True when the message may be deleted.
   *
   * A redelivered message carries the same task token and changes nothing. A message for a step that already has
   * an open request, with a different token, comes from a later park of that step (the task attempt that sent
   * the first one failed and Step Functions started another, whose token is the only one that still resumes the
   * run): the earlier request is superseded. A late message older than a request already recorded for the same
   * step is stored as superseded at once, so a stale token is never offered for a decision.
   */
  async intake(message: QueueMessage): Promise<boolean> {
    const parsed = OperatorRequestMessageSchema.safeParse(safeJson(message.body));
    if (!parsed.success) {
      this.#log.warn(
        { messageId: message.id, receiveCount: message.receiveCount },
        'operator request message is malformed',
      );
      return false;
    }
    const { taskToken, kind: _kind, ...fields } = parsed.data;
    // System access: the message names a run; the registry says which tenant owns it, and the message must agree.
    const owner = await this.#deps.db.system((sql) =>
      sql.maybe(
        z.object({ tenant_id: TenantIdSchema, environment: z.string() }),
        'SELECT tenant_id, environment FROM runs WHERE run_id = $1',
        [fields.runId],
      ),
    );
    if (owner === undefined) {
      this.#log.warn({ runId: fields.runId }, 'operator request for a run the registry does not know');
      return false;
    }
    if (owner.tenant_id !== fields.tenantId || owner.environment !== fields.environment) {
      this.#log.error(
        { code: 'isolation_violation', runId: fields.runId },
        'operator request names a foreign run',
      );
      return false;
    }
    const tokenHash = createHash('sha256').update(taskToken).digest('hex');
    const now = this.#deps.clock.now();
    await this.#deps.db.tenant(owner.tenant_id, async (sql) => {
      // One intake per run at a time, so two deliveries handled at once cannot both open a request for a step.
      await sql.one(
        z.object({ run_id: z.string() }),
        'SELECT run_id FROM runs WHERE run_id = $1 FOR UPDATE',
        [fields.runId],
      );
      const seen = await sql.maybe(
        z.object({ request_id: z.string() }),
        'SELECT request_id FROM operator_requests WHERE task_token_hash = $1',
        [tokenHash],
      );
      if (seen !== undefined) return;
      const step = [fields.runId, fields.stepId, fields.itemKey ?? null] as const;
      const later = await sql.maybe(
        z.object({ request_id: z.string() }),
        `SELECT request_id FROM operator_requests
          WHERE run_id = $1 AND step_id = $2 AND item_key IS NOT DISTINCT FROM $3 AND requested_at > $4 LIMIT 1`,
        [...step, fields.requestedAt],
      );
      const state: OperatorRequestState = later === undefined ? 'open' : 'superseded';
      if (state === 'open') {
        await sql.exec(
          `UPDATE operator_requests SET state = 'superseded', updated_at = now()
            WHERE run_id = $1 AND step_id = $2 AND item_key IS NOT DISTINCT FROM $3 AND state = 'open'`,
          [...step],
        );
      }
      const record = StoredRequestSchema.parse({
        ...fields,
        requestId: newId('opr', now),
        createdAt: now.toISOString(),
      });
      await sql.exec(
        `INSERT INTO operator_requests (tenant_id, request_id, run_id, environment, step_id, item_key, reason, state,
                                        requested_at, record, task_token_hash, task_token)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (tenant_id, task_token_hash) DO NOTHING`,
        [
          owner.tenant_id,
          record.requestId,
          record.runId,
          record.environment,
          record.stepId,
          record.itemKey ?? null,
          record.reason,
          state,
          record.requestedAt,
          JSON.stringify(record),
          tokenHash,
          taskToken,
        ],
      );
    });
    return true;
  }

  // --- Reading -----------------------------------------------------------------------------------------

  /** The tenant's operator requests, newest first, for its operators and owners. */
  /** The tenant's requests, newest first; row-level security alone decides which exist, filters only narrow. */
  async list(
    auth: AuthContext,
    filter: { state?: OperatorRequestState | undefined; runId?: RunId | undefined } = {},
  ): Promise<OperatorRequestSummary[]> {
    requireDecider(auth);
    const rows = await this.#deps.db.tenant(auth.tenant.tenantId, (sql) =>
      sql.many(
        RequestRow.extend({ run_status: RunStatusSchema }),
        `SELECT o.record, o.state, r.status AS run_status
           FROM operator_requests o JOIN runs r ON r.run_id = o.run_id
          WHERE ($1::text IS NULL OR o.state = $1) AND ($2::text IS NULL OR o.run_id = $2)
          ORDER BY o.requested_at DESC, o.request_id DESC LIMIT 200`,
        [filter.state ?? null, filter.runId ?? null],
      ),
    );
    return rows.map((row) =>
      OperatorRequestSummarySchema.parse({ ...row.record, state: row.state, runStatus: row.run_status }),
    );
  }

  async get(auth: AuthContext, requestId: OperatorRequestId): Promise<OperatorRequestDetail> {
    requireDecider(auth);
    return this.#deps.db.tenant(auth.tenant.tenantId, async (sql) => {
      const { request, runStatus } = await this.#load(sql, requestId);
      const decision = await this.#decision(sql, requestId);
      const refusal = refusalOf(request, runStatus);
      return {
        request,
        runStatus,
        ...(decision === undefined ? {} : { decision }),
        canDecide: refusal === undefined,
        ...(refusal === undefined ? {} : { cannotDecideReason: refusal }),
      };
    });
  }

  async #load(
    sql: Sql,
    requestId: string,
    forUpdate = false,
  ): Promise<{ request: OperatorRequest; runStatus: RunStatus }> {
    const row = await sql.maybe(
      RequestRow.extend({ run_status: RunStatusSchema }),
      `SELECT o.record, o.state, r.status AS run_status
         FROM operator_requests o JOIN runs r ON r.run_id = o.run_id
        WHERE o.request_id = $1${forUpdate ? ' FOR UPDATE OF o' : ''}`,
      [requestId],
    );
    if (row === undefined) throw notFound('The operator request');
    return {
      request: OperatorRequestSchema.parse({ ...row.record, state: row.state }),
      runStatus: row.run_status,
    };
  }

  async #decision(sql: Sql, requestId: string): Promise<OperatorDecision | undefined> {
    const row = await sql.maybe(
      DecisionRow,
      'SELECT request_id, decision, decided_by, reason, decided_at FROM operator_decisions WHERE request_id = $1',
      [requestId],
    );
    if (row === undefined) return undefined;
    return OperatorDecisionSchema.parse({
      requestId: row.request_id,
      decision: row.decision,
      decidedBy: row.decided_by,
      reason: row.reason,
      decidedAt: row.decided_at,
    });
  }

  // --- Decisions ---------------------------------------------------------------------------------------

  /**
   * Records a person's decision and answers the task token with it. The row lock and the decision table's primary
   * key make a second decision fail; the outbox entry is written in the same transaction, so the answer reaches
   * Step Functions even if the call fails now (the relay repeats it; a token answers once).
   */
  async decide(
    auth: AuthContext,
    requestId: OperatorRequestId,
    body: z.infer<typeof DecideOperatorRequestSchema>,
    signal: AbortSignal,
  ): Promise<{ request: OperatorRequest; decision: OperatorDecision }> {
    requireDecider(auth);
    const value = body.decision;
    // The contract trims and requires it; checked again here because the service is also called without the route.
    const reason = body.reason.trim();
    if (reason === '') throw invalid('A decision on an operator request needs a reason.');
    const tenantId = auth.tenant.tenantId;
    const now = this.#deps.clock.now();
    const result = await this.#deps.db.tenant(tenantId, async (sql) => {
      const { request, runStatus } = await this.#load(sql, requestId, true);
      if ((await this.#decision(sql, requestId)) !== undefined)
        throw conflict('This request is already decided.');
      const refusal = refusalOf(request, runStatus);
      if (refusal !== undefined) throw conflict(refusal);
      const decision = OperatorDecisionSchema.parse({
        requestId,
        decision: value,
        decidedBy: auth.userId,
        reason,
        decidedAt: now.toISOString(),
      });
      await sql.exec(
        `INSERT INTO operator_decisions (tenant_id, request_id, decision, decided_by, reason, decided_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [tenantId, requestId, value, auth.userId, reason, decision.decidedAt],
      );
      await sql.exec(
        `UPDATE operator_requests SET state = 'decided', updated_at = now() WHERE request_id = $1`,
        [requestId],
      );
      const outboxId = await enqueue(
        sql,
        tenantId,
        {
          kind: 'send_operator_result',
          environment: request.environment,
          requestId,
          output: OperatorTaskOutputSchema.parse({ decision: value }),
        },
        now,
      );
      await recordAudit(sql, {
        tenantId,
        actor: auth.userId,
        action: `operator.${value}`,
        subject: requestId,
        details: {
          runId: request.runId,
          stepId: request.stepId,
          ...(request.itemKey === undefined ? {} : { itemKey: request.itemKey }),
          parkReason: request.reason,
          ...(request.tool === undefined ? {} : { tool: request.tool }),
          ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
          ...(request.actionHash === undefined ? {} : { actionHash: request.actionHash }),
          ...(request.ledgerState === undefined ? {} : { ledgerState: request.ledgerState }),
          reason,
        },
        at: now,
      });
      return { request: OperatorRequestSchema.parse({ ...request, state: 'decided' }), decision, outboxId };
    });
    await this.#relay.dispatch(tenantId, result.outboxId, signal);
    return { request: result.request, decision: result.decision };
  }
}

function requireDecider(auth: AuthContext): void {
  if (!auth.membership.roles.some((role) => DECIDERS.includes(role))) {
    throw new PlatformError(
      'forbidden',
      'Only an operator or an owner of the tenant handles operator requests.',
      {
        details: { requires: [...DECIDERS] },
      },
    );
  }
}

/** Why a request cannot be decided now, or undefined when it can. */
function refusalOf(request: OperatorRequest, runStatus: RunStatus): string | undefined {
  if (request.state === 'decided') return 'This request is already decided.';
  if (request.state === 'superseded') {
    return 'A later request for the same step replaced this one; decide that one instead.';
  }
  if (FINAL_RUN_STATES.includes(runStatus)) return `The run is ${runStatus}; there is nothing to resume.`;
  return undefined;
}
