import {
  PLATFORM_BASELINE_RULES,
  PlatformError,
  checkCedar,
  compilePolicyTemplate,
  evaluatePolicies,
  type AuthzRequest,
  type PolicyDecision,
  type PolicyEffect,
  type PolicyRule,
  type PolicyTemplate,
} from '@platform/core';
import { camelAll, j, type Q } from '../db';
import type { Platform } from '../platform';

export interface AuditEvent {
  tenantId: string;
  actorType: string;
  actorId: string;
  action: string;
  resourceType?: string;
  resourceId?: string;
  outcome?: string;
  details?: unknown;
  correlationId?: string;
}

/** Append-only audit trail (UPDATE/DELETE revoked for the application role). */
export class AuditService {
  constructor(private readonly p: Platform) {}
  async record(q: Q, e: AuditEvent) {
    await q.q(
      `insert into audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, outcome, details, correlation_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
      [e.tenantId, e.actorType, e.actorId, e.action, e.resourceType ?? null, e.resourceId ?? null, e.outcome ?? 'success', j(e.details ?? {}), e.correlationId ?? null],
    );
  }
  recordTx(e: AuditEvent) {
    return this.p.db.tenant(e.tenantId, (q) => this.record(q, e));
  }
  async list(tenantId: string, limit = 200) {
    return this.p.db.tenant(tenantId, async (q) =>
      camelAll(await q.q('select id::text, at, actor_type, actor_id, action, resource_type, resource_id, outcome, details, correlation_id from audit_events order by id desc limit $1', [limit])),
    );
  }
}

export interface UsageEvent {
  tenantId: string;
  kind: 'model' | 'tool' | 'run' | 'agent_run' | 'storage';
  quantity: number;
  unit: string;
  costUsd?: number;
  model?: string | null;
  workspaceId?: string | null;
  userId?: string | null;
  agentId?: string | null;
  workflowId?: string | null;
  runId?: string | null;
  details?: unknown;
}

/** Metering: every model call, tool call and run is attributed to tenant/workspace/user/agent/workflow/run. */
export class UsageService {
  constructor(private readonly p: Platform) {}
  async record(q: Q, e: UsageEvent) {
    await q.q(
      `insert into usage_events (tenant_id, kind, quantity, unit, cost_usd, model, workspace_id, user_id, agent_id, workflow_id, run_id, details)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)`,
      [e.tenantId, e.kind, e.quantity, e.unit, e.costUsd ?? 0, e.model ?? null, e.workspaceId ?? null, e.userId ?? null, e.agentId ?? null, e.workflowId ?? null, e.runId ?? null, j(e.details ?? {})],
    );
    if (e.runId && e.costUsd) await q.q('update workflow_runs set cost_usd = cost_usd + $2 where id = $1', [e.runId, e.costUsd]);
  }
  recordTx(e: UsageEvent) {
    return this.p.db.tenant(e.tenantId, (q) => this.record(q, e));
  }
  async summary(tenantId: string) {
    return this.p.db.tenant(tenantId, async (q) => {
      const monthStart = new Date(Date.UTC(this.p.clock.now().getUTCFullYear(), this.p.clock.now().getUTCMonth(), 1));
      const totals = await q.one(
        `select coalesce(sum(cost_usd), 0)::float8 as cost_usd,
                coalesce(sum(case when kind = 'model' then quantity end), 0)::float8 as tokens,
                count(*) filter (where kind = 'model')::int as model_calls,
                count(*) filter (where kind = 'tool')::int as tool_calls,
                count(*) filter (where kind = 'run')::int as runs
           from usage_events where at >= $1`,
        [monthStart],
      );
      const byModel = await q.q(`select model, sum(quantity)::float8 as tokens, sum(cost_usd)::float8 as cost_usd, count(*)::int as calls from usage_events where kind = 'model' and at >= $1 group by model order by 3 desc`, [monthStart]);
      const byAgent = await q.q(
        `select a.name, u.agent_id, sum(u.cost_usd)::float8 as cost_usd, count(*)::int as model_calls from usage_events u join agents a on a.id = u.agent_id
          where u.kind = 'model' and u.at >= $1 group by a.name, u.agent_id order by 3 desc`,
        [monthStart],
      );
      const byWorkflow = await q.q(
        `select w.name, u.workflow_id, sum(u.cost_usd)::float8 as cost_usd, count(*)::int as events from usage_events u join workflows w on w.id = u.workflow_id
          where u.at >= $1 group by w.name, u.workflow_id order by 3 desc`,
        [monthStart],
      );
      const byDay = await q.q(`select to_char(date_trunc('day', at), 'YYYY-MM-DD') as day, sum(cost_usd)::float8 as cost_usd, count(*)::int as events from usage_events where at >= $1 group by 1 order by 1`, [monthStart]);
      const limits = await q.one('select * from tenant_limits');
      return {
        month: monthStart.toISOString().slice(0, 7),
        totals: { costUsd: totals?.cost_usd ?? 0, tokens: totals?.tokens ?? 0, modelCalls: totals?.model_calls ?? 0, toolCalls: totals?.tool_calls ?? 0, runs: totals?.runs ?? 0 },
        byModel: camelAll(byModel),
        byAgent: camelAll(byAgent),
        byWorkflow: camelAll(byWorkflow),
        byDay: camelAll(byDay),
        limits: limits && {
          maxConcurrentRuns: limits.max_concurrent_runs,
          maxRunsPerMinute: limits.max_runs_per_minute,
          monthlyModelBudgetUsd: Number(limits.monthly_model_budget_usd),
          maxAgentIterations: limits.max_agent_iterations,
          maxWorkflowNodes: limits.max_workflow_nodes,
          disabledNodeTypes: limits.disabled_node_types,
        },
      };
    });
  }
}

/** Noisy-neighbour protection: admission control on run creation + monthly model budget. */
export class QuotaService {
  constructor(private readonly p: Platform) {}

  async limits(q: Q) {
    const l = await q.one('select * from tenant_limits');
    if (!l) throw new PlatformError('NOT_CONFIGURED', 'tenant limits missing');
    return l;
  }

  async admitRun(q: Q) {
    const l = await this.limits(q);
    const since = new Date(this.p.clock.now().getTime() - 60_000);
    const c = await q.one<{ recent: number; active: number }>(
      `select count(*) filter (where created_at >= $1)::int as recent,
              count(*) filter (where status in ('queued', 'running'))::int as active
         from workflow_runs where parent_run_id is null`,
      [since],
    );
    if ((c?.recent ?? 0) >= l.max_runs_per_minute) {
      throw new PlatformError('QUOTA_EXCEEDED', `Run rate limit reached (${l.max_runs_per_minute}/min)`, { details: { retryAfterSeconds: 60, limit: 'max_runs_per_minute' } });
    }
    if ((c?.active ?? 0) >= l.max_concurrent_runs) {
      throw new PlatformError('QUOTA_EXCEEDED', `Concurrent run limit reached (${l.max_concurrent_runs})`, { details: { retryAfterSeconds: 15, limit: 'max_concurrent_runs' } });
    }
  }

  async remainingBudgetUsd(tenantId: string): Promise<number> {
    return this.p.db.tenant(tenantId, async (q) => {
      const now = this.p.clock.now();
      const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const l = await this.limits(q);
      const spent = await q.one<{ s: number }>(`select coalesce(sum(cost_usd), 0)::float8 as s from usage_events where kind = 'model' and at >= $1`, [monthStart]);
      return Number(l.monthly_model_budget_usd) - (spent?.s ?? 0);
    });
  }
}

/** Policy administration point + decision point wiring. Tenant rules live in Postgres; baseline rules in code. */
export class PolicyService {
  constructor(private readonly p: Platform) {}

  async rules(tenantId: string): Promise<PolicyRule[]> {
    if (this.p.faults.policyStoreDown) throw new Error('policy store unreachable (injected fault)');
    const rows = await this.p.db.tenant(tenantId, (q) => q.q('select id, name, description, effect, cedar, enabled from policy_rules where enabled'));
    return [...PLATFORM_BASELINE_RULES, ...rows.map((r) => ({ id: r.id, name: r.name, description: r.description, effect: r.effect, cedar: r.cedar, enabled: r.enabled, source: 'tenant' as const }))];
  }

  async decide(req: AuthzRequest): Promise<PolicyDecision> {
    return evaluatePolicies(req, await this.rules(req.tenantId));
  }

  async list(tenantId: string) {
    const rows = await this.p.db.tenant(tenantId, (q) => q.q('select * from policy_rules order by created_at'));
    return { platform: PLATFORM_BASELINE_RULES, tenant: camelAll(rows) };
  }

  async setEnabled(tenantId: string, userId: string, id: string, enabled: boolean) {
    return this.p.db.tenant(tenantId, async (q) => {
      const row = await q.one('update policy_rules set enabled = $2, updated_at = $3 where id = $1 returning *', [id, enabled, this.p.clock.now()]);
      if (!row) throw new PlatformError('NOT_FOUND', 'policy not found');
      await this.p.audit.record(q, { tenantId, actorType: 'user', actorId: userId, action: enabled ? 'policy.enabled' : 'policy.disabled', resourceType: 'policy', resourceId: id, details: { name: row.name } });
      return camelAll([row])[0];
    });
  }

  async create(q: Q, tenantId: string, userId: string | null, input: { name: string; description?: string; effect: PolicyEffect; cedar?: string; template?: PolicyTemplate }) {
    let cedar = input.cedar;
    if (input.template) {
      try {
        cedar = compilePolicyTemplate(input.template, input.effect);
      } catch (e) {
        throw new PlatformError('VALIDATION_FAILED', (e as Error).message);
      }
    }
    if (!cedar) throw new PlatformError('VALIDATION_FAILED', 'cedar or template required');
    const check = checkCedar(cedar, input.effect);
    if (!check.ok) throw new PlatformError('VALIDATION_FAILED', `Invalid policy: ${check.error}`);
    const row = await q.one(
      `insert into policy_rules (tenant_id, name, description, effect, cedar, template, created_by) values ($1, $2, $3, $4, $5, $6::jsonb, $7) returning *`,
      [tenantId, input.name, input.description ?? '', input.effect, cedar, input.template ? j(input.template) : null, userId],
    );
    await this.p.audit.record(q, { tenantId, actorType: 'user', actorId: userId ?? 'system', action: 'policy.created', resourceType: 'policy', resourceId: row!.id, details: { name: input.name, effect: input.effect, cedar } });
    return row!;
  }
}
