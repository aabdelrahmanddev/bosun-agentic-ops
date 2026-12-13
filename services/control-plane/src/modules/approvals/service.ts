import {
  type ApprovalDecision,
  ApprovalDecisionSchema,
  type ApprovalEvidence,
  type ApprovalRequest,
  ApprovalRequestMessageSchema,
  ApprovalRequestSchema,
  type ApprovalState,
  ApprovalTaskOutputSchema,
  type ApprovalVerdict,
  approvalTokenObjectKey,
  isPlatformError,
  PLATFORM_ROLES,
  PlatformError,
  RunIdSchema,
  STEP_ERRORS,
  type TenantId,
  TenantIdSchema,
  tenantObjectPrefix,
} from '@bosun/contracts';
import {
  type ApproverIneligibility,
  checkApproverEligibility,
  expireApproval,
  mintApprovalToken,
  utf8Bytes,
} from '@bosun/core';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { isoColumn, type Sql } from '../../db/db.ts';
import type { Deps } from '../../deps.ts';
import type { AuthContext } from '../../http/auth.ts';
import { recordAudit } from '../../lib/audit.ts';
import type { QueueMessage } from '../../ports/aws.ts';
import { conflict, notFound } from '../common.ts';
import { enqueue, type OutboxRelay } from '../runs/outbox.ts';

const ApprovalRow = z.object({ record: ApprovalRequestSchema });
const DecisionRow = z.object({
  approval_id: z.string(),
  verdict: z.string(),
  decided_by: z.string(),
  reason: z.string().nullable(),
  token_nonce: z.string().nullable(),
  decided_at: isoColumn,
});

const REASONS: Readonly<Record<ApproverIneligibility, string>> = {
  wrong_tenant: 'The request belongs to another tenant.',
  not_open: 'The request is already decided or expired.',
  expired: 'The request has expired.',
  missing_role: 'Your roles do not include the one this request needs.',
  is_requester: 'You started this run.',
  is_author: 'You authored this workflow version.',
  no_limit: 'Your membership carries no approval limit.',
  limit_too_low: 'The amount is above your approval limit.',
};

/** Roles that see every request in the inbox, though they may decide only those their own roles allow. */
const OVERSEERS: readonly string[] = [PLATFORM_ROLES.owner, PLATFORM_ROLES.operator];

const EVIDENCE_LIMIT = 64 * 1024;

export class ApprovalsService {
  readonly #deps: Deps;
  readonly #relay: OutboxRelay;
  readonly #log: FastifyBaseLogger;

  constructor(deps: Deps, relay: OutboxRelay, log: FastifyBaseLogger) {
    this.#deps = deps;
    this.#relay = relay;
    this.#log = log;
  }

  // --- Intake ----------------------------------------------------------------------------------------

  /** Records an approval request from the queue. True when the message may be deleted. */
  async intake(message: QueueMessage): Promise<boolean> {
    const parsed = ApprovalRequestMessageSchema.safeParse(safeJson(message.body));
    if (!parsed.success) {
      this.#log.warn(
        { messageId: message.id, receiveCount: message.receiveCount },
        'approval request message is malformed',
      );
      return false;
    }
    const request = parsed.data;
    // System access: the message names a run; the registry says which tenant owns it, and the message must agree.
    const owner = await this.#deps.db.system((sql) =>
      sql.maybe(
        z.object({ tenant_id: TenantIdSchema, environment: z.string() }),
        'SELECT tenant_id, environment FROM runs WHERE run_id = $1',
        [request.runId],
      ),
    );
    if (owner === undefined) {
      this.#log.warn({ runId: request.runId }, 'approval request for a run the registry does not know');
      return false;
    }
    if (owner.tenant_id !== request.tenantId || owner.environment !== request.environment) {
      this.#log.error(
        { code: 'isolation_violation', approvalId: request.approvalId },
        'approval request names a foreign run',
      );
      return false;
    }
    const { taskToken, ...fields } = request;
    const record = ApprovalRequestSchema.parse({
      ...fields,
      state: 'pending',
      createdAt: this.#deps.clock.now().toISOString(),
    });
    await this.#deps.db.tenant(owner.tenant_id, async (sql) => {
      await sql.exec(
        `INSERT INTO approvals (tenant_id, approval_id, run_id, environment, state, required_role, expires_at, record, task_token)
         VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7, $8)
         ON CONFLICT (approval_id) DO UPDATE SET task_token = EXCLUDED.task_token, updated_at = now()
           WHERE approvals.state IN ('pending', 'escalated')`,
        [
          owner.tenant_id,
          record.approvalId,
          record.runId,
          record.environment,
          record.requiredRole,
          record.expiresAt,
          JSON.stringify(record),
          taskToken,
        ],
      );
    });
    return true;
  }

  // --- Inbox -------------------------------------------------------------------------------------------

  async inbox(auth: AuthContext, state: ApprovalState | undefined): Promise<ApprovalRequest[]> {
    const seesAll = auth.membership.roles.some((role) => OVERSEERS.includes(role));
    const rows = await this.#deps.db.tenant(auth.tenant.tenantId, (sql) =>
      sql.many(
        ApprovalRow,
        `SELECT record FROM approvals
          WHERE ($1::text IS NULL OR state = $1) AND ($2 OR required_role = ANY($3::text[]))
          ORDER BY created_at DESC LIMIT 200`,
        [state ?? null, seesAll, auth.membership.roles],
      ),
    );
    return rows.map((row) => row.record);
  }

  async #load(sql: Sql, approvalId: string, forUpdate = false): Promise<ApprovalRequest> {
    const row = await sql.maybe(
      ApprovalRow,
      `SELECT record FROM approvals WHERE approval_id = $1${forUpdate ? ' FOR UPDATE' : ''}`,
      [approvalId],
    );
    if (row === undefined) throw notFound('The approval request');
    return row.record;
  }

  async #decision(sql: Sql, approvalId: string): Promise<ApprovalDecision | undefined> {
    const row = await sql.maybe(
      DecisionRow,
      'SELECT approval_id, verdict, decided_by, reason, token_nonce, decided_at FROM approval_decisions WHERE approval_id = $1',
      [approvalId],
    );
    if (row === undefined) return undefined;
    return ApprovalDecisionSchema.parse({
      approvalId: row.approval_id,
      verdict: row.verdict,
      decidedBy: row.decided_by,
      ...(row.reason === null ? {} : { reason: row.reason }),
      ...(row.token_nonce === null ? {} : { tokenNonce: row.token_nonce }),
      decidedAt: row.decided_at,
    });
  }

  async get(auth: AuthContext, approvalId: string) {
    return this.#deps.db.tenant(auth.tenant.tenantId, async (sql) => {
      const approval = await this.#load(sql, approvalId);
      const decision = await this.#decision(sql, approvalId);
      const eligibility = checkApproverEligibility(approval, auth.membership, this.#deps.clock.now());
      return {
        approval,
        ...(decision === undefined ? {} : { decision }),
        canDecide: eligibility.eligible,
        ...(eligibility.eligible ? {} : { cannotDecideReason: REASONS[eligibility.reason] }),
      };
    });
  }

  /** The evidence objects of a request, read from the tenant's bucket with the reader role. */
  async evidence(auth: AuthContext, approvalId: string, signal: AbortSignal): Promise<ApprovalEvidence[]> {
    const tenantId = auth.tenant.tenantId;
    const approval = await this.#deps.db.tenant(tenantId, (sql) => this.#load(sql, approvalId));
    const prefix = tenantObjectPrefix(tenantId, approval.environment);
    const evidence: ApprovalEvidence[] = [];
    for (const ref of approval.evidenceRefs) {
      // A reference outside the request's own environment is not read, whatever the request says.
      if (!ref.startsWith(prefix)) continue;
      const object = await this.#deps.ports.objects.getObject({ tenantId, key: ref, signal });
      if (object === undefined) continue;
      const truncated = object.body.byteLength > EVIDENCE_LIMIT;
      evidence.push({
        ref,
        contentType: object.contentType,
        content: new TextDecoder('utf-8', { fatal: false }).decode(object.body.subarray(0, EVIDENCE_LIMIT)),
        truncated,
      });
    }
    return evidence;
  }

  // --- Decisions ---------------------------------------------------------------------------------------

  /**
   * Records a person's decision. Eligibility is decided again here (role, limit, neither the initiator nor the
   * author); the primary key of the decision table makes a second decision fail. An approval of a denied call
   * mints the token bound to the action hash and stores it where the executor reads it before the task resumes.
   */
  async decide(
    auth: AuthContext,
    approvalId: string,
    request: { verdict: ApprovalVerdict; reason: string },
    signal: AbortSignal,
  ): Promise<{ approval: ApprovalRequest; decision: ApprovalDecision }> {
    const tenantId = auth.tenant.tenantId;
    const now = this.#deps.clock.now();
    const result = await this.#deps.db.tenant(tenantId, async (sql) => {
      const approval = await this.#load(sql, approvalId, true);
      if ((await this.#decision(sql, approvalId)) !== undefined)
        throw conflict('This request is already decided.');
      const eligibility = checkApproverEligibility(approval, auth.membership, now);
      if (!eligibility.eligible) {
        const reason = REASONS[eligibility.reason];
        if (eligibility.reason === 'not_open' || eligibility.reason === 'expired') throw conflict(reason);
        throw new PlatformError('forbidden', reason, { details: { reason: eligibility.reason } });
      }
      const state = request.verdict === 'approve' ? 'approved' : 'rejected';
      const decided = ApprovalRequestSchema.parse({ ...approval, state });
      let tokenNonce: string | undefined;
      if (state === 'approved' && decided.origin === 'policy_denial') {
        const { token, claims } = await mintApprovalToken(
          this.#deps.ports.approvalSigner,
          this.#deps.clock,
          this.#deps.random,
          {
            issuer: this.#deps.settings.issuer,
            request: decided,
            approver: auth.userId,
            signal,
          },
        );
        tokenNonce = claims.nonce;
        await this.#deps.ports.objects.putPayload({
          tenantId,
          environment: decided.environment,
          key: approvalTokenObjectKey(
            tenantId,
            decided.environment,
            RunIdSchema.parse(decided.runId),
            decided.approvalId,
          ),
          body: utf8Bytes(token),
          contentType: 'application/jose',
          signal,
        });
      }
      const reason = request.reason.trim();
      const decision = ApprovalDecisionSchema.parse({
        approvalId,
        verdict: request.verdict,
        decidedBy: auth.userId,
        ...(reason === '' ? {} : { reason }),
        decidedAt: now.toISOString(),
        ...(tokenNonce === undefined ? {} : { tokenNonce }),
      });
      await sql.exec(
        `INSERT INTO approval_decisions (tenant_id, approval_id, verdict, decided_by, reason, token_nonce, decided_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          tenantId,
          approvalId,
          request.verdict,
          auth.userId,
          decision.reason ?? null,
          tokenNonce ?? null,
          decision.decidedAt,
        ],
      );
      await sql.exec(
        'UPDATE approvals SET state = $2, record = $3, updated_at = now() WHERE approval_id = $1',
        [approvalId, state, JSON.stringify(decided)],
      );
      const outboxId = await enqueue(
        sql,
        tenantId,
        {
          kind: 'send_task_result',
          environment: decided.environment,
          approvalId: decided.approvalId,
          result: {
            success: ApprovalTaskOutputSchema.parse({ decision: state, approvalId: decided.approvalId }),
          },
        },
        now,
      );
      await recordAudit(sql, {
        tenantId,
        actor: auth.userId,
        action: `approval.${state}`,
        subject: approvalId,
        details: {
          runId: decided.runId,
          actionHash: decided.actionHash,
          ...(reason === '' ? {} : { reason }),
        },
        at: now,
      });
      return { approval: decided, decision, outboxId };
    });
    await this.#relay.dispatch(tenantId, result.outboxId, signal);
    return { approval: result.approval, decision: result.decision };
  }

  // --- Expiry ------------------------------------------------------------------------------------------

  /**
   * Escalates or expires the requests whose time has run out. An expired request fails its task with
   * `Bosun.ApprovalExpired`, which the state machine routes like a rejection.
   */
  async sweep(signal: AbortSignal): Promise<number> {
    // System access: expiry is a clock event across tenants; the due requests say whose they are.
    const due = await this.#deps.db.system((sql) =>
      sql.many(
        z.object({ tenant_id: TenantIdSchema, approval_id: z.string() }),
        `SELECT tenant_id, approval_id FROM approvals WHERE state IN ('pending', 'escalated') AND expires_at <= $1
          ORDER BY expires_at LIMIT 50`,
        [this.#deps.clock.now().toISOString()],
      ),
    );
    for (const row of due) {
      if (signal.aborted) break;
      try {
        await this.#expire(row.tenant_id, row.approval_id, signal);
      } catch (error) {
        this.#log.error(
          { err: isPlatformError(error) ? error.code : error, approvalId: row.approval_id },
          'approval expiry failed',
        );
      }
    }
    return due.length;
  }

  async #expire(tenantId: TenantId, approvalId: string, signal: AbortSignal): Promise<void> {
    const now = this.#deps.clock.now();
    const outboxId = await this.#deps.db.tenant(tenantId, async (sql) => {
      const approval = await this.#load(sql, approvalId, true);
      const result = expireApproval(this.#deps.clock, approval);
      if (!result.changed) return undefined;
      const next = result.request;
      await sql.exec(
        'UPDATE approvals SET state = $2, required_role = $3, expires_at = $4, record = $5, updated_at = now() WHERE approval_id = $1',
        [approvalId, next.state, next.requiredRole, next.expiresAt, JSON.stringify(next)],
      );
      await recordAudit(sql, {
        tenantId,
        actor: 'platform',
        action: `approval.${result.outcome}`,
        subject: approvalId,
        details: { runId: next.runId, requiredRole: next.requiredRole },
        at: now,
      });
      if (result.outcome !== 'expired') return undefined;
      return enqueue(
        sql,
        tenantId,
        {
          kind: 'send_task_result',
          environment: next.environment,
          approvalId: next.approvalId,
          result: {
            failure: {
              error: STEP_ERRORS.approvalExpired,
              cause: 'No eligible person decided before the request expired.',
            },
          },
        },
        now,
      );
    });
    if (outboxId !== undefined) await this.#relay.dispatch(tenantId, outboxId, signal);
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
