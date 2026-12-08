import { PlatformError, assertCan, type PolicyDecision, type ToolCall, type UserPrincipal } from '@platform/core';
import { camel, camelAll, j, type Q } from '../db';
import type { Platform } from '../platform';

/**
 * Human approvals. Two kinds:
 *  - workflow_step: an explicit Approval node in a workflow;
 *  - policy_gate:   a tool call whose policy decision was require_approval. The exact call is frozen
 *    (input + action hash) and only that call can execute after approval. No time-of-check/time-of-use gap.
 * Decisions enforce RBAC (approval:decide + required role), ABAC (approval limit) and separation of duties.
 */
export class ApprovalService {
  constructor(private readonly p: Platform) {}

  async findForAction(tenantId: string, actionHash: string, approvalId?: string) {
    return this.p.db.tenant(tenantId, async (q) => {
      const row = approvalId
        ? await q.one('select id, status from approvals where id = $1 and action_hash = $2', [approvalId, actionHash])
        : await q.one(
            `select id, status from approvals where action_hash = $1 and status in ('pending', 'approved', 'executed') order by created_at desc limit 1`,
            [actionHash],
          );
      return row ? { id: row.id as string, status: row.status } : null;
    });
  }

  async requestForAction(input: {
    tenantId: string;
    actionHash: string;
    call: Omit<ToolCall, 'approvalId'>;
    tool: { connector: string; action: string; risk: string; name: string };
    decision: PolicyDecision;
  }): Promise<{ id: string }> {
    const { call } = input;
    const amountCents = typeof call.input.amountCents === 'number' ? call.input.amountCents : undefined;
    return this.p.db.tenant(input.tenantId, async (q) => {
      const row = await q.one(
        `insert into approvals (tenant_id, kind, status, title, summary, run_id, node_id, agent_run_id, required_role, requested_by_type, requested_by_id, requested_by_user, action, action_hash, context, decision, expires_at)
         values ($1, 'policy_gate', 'pending', $2, $3, $4, $5, $6, 'approver', $7, $8, $9, $10::jsonb, $11, $12::jsonb, $13::jsonb, $14) returning id`,
        [
          input.tenantId,
          `${input.tool.name} (${call.toolRef}) requested by ${call.principal.label}`,
          [call.rationale, ...input.decision.reasons].filter(Boolean).join('\n'),
          call.attribution.runId ?? null,
          call.attribution.nodeId ?? null,
          (call.context?.agentRunId as string | undefined) ?? null,
          call.principal.type,
          call.principal.id,
          (call.principal.attrs.onBehalfOfUserId as string | undefined) ?? null,
          j(call),
          input.actionHash,
          j({ toolRef: call.toolRef, risk: input.tool.risk, input: call.input, amountCents }),
          j(input.decision),
          new Date(this.p.clock.now().getTime() + 72 * 3_600_000),
        ],
      );
      await this.p.audit.record(q, {
        tenantId: input.tenantId,
        actorType: call.principal.type,
        actorId: call.principal.id,
        action: 'approval.requested',
        resourceType: 'approval',
        resourceId: row!.id,
        details: { toolRef: call.toolRef, reasons: input.decision.reasons },
      });
      return { id: row!.id as string };
    });
  }

  async markExecuted(tenantId: string, id: string, result: { ok: boolean; output?: unknown; error?: string }) {
    await this.p.db.tenant(tenantId, (q) =>
      q.q(`update approvals set status = $2, execution_result = $3::jsonb where id = $1 and status in ('approved', 'executed')`, [id, result.ok ? 'executed' : 'failed', j(result)]),
    );
  }

  async createWorkflowStep(
    q: Q,
    input: { tenantId: string; runId: string; nodeId: string; title: string; summary: string; requiredRole: string; details: unknown; requestedByUser: string | null; expiresAt: Date },
  ): Promise<string> {
    const row = await q.one(
      `insert into approvals (tenant_id, kind, status, title, summary, run_id, node_id, required_role, requested_by_type, requested_by_id, requested_by_user, context, expires_at)
       values ($1, 'workflow_step', 'pending', $2, $3, $4, $5, $6, 'WorkflowRun', $10, $7, $8::jsonb, $9) returning id`,
      [input.tenantId, input.title, input.summary, input.runId, input.nodeId, input.requiredRole, input.requestedByUser, j(input.details ?? {}), input.expiresAt, String(input.runId)],
    );
    await this.p.audit.record(q, { tenantId: input.tenantId, actorType: 'WorkflowRun', actorId: input.runId, action: 'approval.requested', resourceType: 'approval', resourceId: row!.id, details: { nodeId: input.nodeId, title: input.title } });
    return row!.id;
  }

  async list(principal: UserPrincipal, status?: string) {
    assertCan(principal, 'approval:read');
    return this.p.db.tenant(principal.tenantId, async (q) =>
      camelAll(
        await q.q(
          `select a.*, w.name as workflow_name from approvals a left join workflow_runs r on r.id = a.run_id left join workflows w on w.id = r.workflow_id
            where ($1::text is null or a.status = $1) order by a.created_at desc limit 200`,
          [status ?? null],
        ),
      ),
    );
  }

  async get(principal: UserPrincipal, id: string) {
    assertCan(principal, 'approval:read');
    const row = await this.p.db.tenant(principal.tenantId, (q) => q.one('select * from approvals where id = $1', [id]));
    if (!row) throw new PlatformError('NOT_FOUND', 'approval not found');
    return camel(row);
  }

  async decide(principal: UserPrincipal, id: string, decision: 'approved' | 'rejected', reason?: string) {
    assertCan(principal, 'approval:decide');
    const tenantId = principal.tenantId;
    const approval = await this.p.db.tenant(tenantId, async (q) => {
      const a = await q.one('select * from approvals where id = $1 for update', [id]);
      if (!a) throw new PlatformError('NOT_FOUND', 'approval not found');
      if (a.status !== 'pending') throw new PlatformError('CONFLICT', `approval is already ${a.status}`);
      if (a.expires_at && new Date(a.expires_at) < this.p.clock.now()) {
        await q.q("update approvals set status = 'expired' where id = $1", [id]);
        throw new PlatformError('CONFLICT', 'approval has expired');
      }
      const roles = new Set([principal.orgRole, ...Object.values(principal.workspaceRoles).flat()]);
      const privileged = principal.orgRole === 'org_owner' || principal.orgRole === 'org_admin';
      if (a.required_role && !roles.has(a.required_role) && !privileged) {
        throw new PlatformError('FORBIDDEN', `requires role ${a.required_role}`);
      }
      if (a.requested_by_user && a.requested_by_user === principal.userId) {
        throw new PlatformError('FORBIDDEN', 'separation of duties: you cannot approve a request you initiated');
      }
      const amount = Number(a.context?.amountCents ?? a.context?.input?.amountCents ?? NaN);
      const limit = principal.attributes.approvalLimitCents;
      if (decision === 'approved' && Number.isFinite(amount) && typeof limit === 'number' && amount > limit) {
        throw new PlatformError('FORBIDDEN', `amount ${amount / 100} exceeds your approval limit of ${limit / 100}`);
      }
      await q.q('update approvals set status = $2, decided_by = $3, decision_reason = $4, decided_at = $5 where id = $1', [id, decision, principal.userId, reason ?? null, this.p.clock.now()]);
      await this.p.audit.record(q, { tenantId, actorType: 'user', actorId: principal.userId, action: `approval.${decision}`, resourceType: 'approval', resourceId: id, details: { reason, title: a.title } });
      return a;
    });

    // Agent-proposed actions: the platform (not the agent) executes exactly the frozen call.
    if (decision === 'approved' && approval.kind === 'policy_gate' && approval.requested_by_type === 'Agent' && approval.action) {
      const frozen = approval.action as ToolCall;
      await this.p.tools.invoke({ ...frozen, approvalId: id });
    }
    if (approval.run_id) await this.p.db.tenant(tenantId, (q) => this.p.engine.enqueue(q, tenantId, approval.run_id, this.p.clock.now()));
    return this.get(principal, id);
  }
}
