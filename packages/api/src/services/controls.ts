import {
  AgentSpecSchema,
  EGRESS_CHANNELS,
  PlatformError,
  assertCan,
  assessCapabilities,
  evaluatePolicies,
  matchEgress,
  validateEgressPattern,
  type AgentSpec,
  type CapabilityProfile,
  type CapabilityTool,
  type EgressChannel,
  type EgressTarget,
  type EgressVerdict,
  type ModelRequest,
  type PolicyRule,
  type UserPrincipal,
} from '@platform/core';
import { CONNECTOR_MAP } from '../connectors/catalog';
import { camelAll, type Q } from '../db';
import type { Platform } from '../platform';

export interface GovernanceSettings {
  egressMode: 'enforce' | 'monitor';
  capabilityPolicy: 'off' | 'warn' | 'enforce';
  maxRunCostUsd: number | null;
}

/** Secure defaults when a tenant has no row yet: enforce egress, warn on the Rule of Two, no per-run cap. */
const DEFAULTS: GovernanceSettings = { egressMode: 'enforce', capabilityPolicy: 'warn', maxRunCostUsd: null };
const REVIEW_DAYS = 30;

/**
 * The tenant's own governance controls, the parts of an "AI operating layer" (docs/research/ai-operating-layer.md)
 * that sit beside the policy engine: egress rules (contain the data), the capability profile of each agent (scope the
 * access), spend at workspace and run scope (control the spend) and the periodic review (close the loop).
 */
export class ControlsService {
  constructor(private readonly p: Platform) {}

  // ------------------------------------------------------------------------------------------ settings
  async settingsQ(q: Q): Promise<GovernanceSettings> {
    const r = await q.one('select egress_mode, capability_policy, max_run_cost_usd from governance_settings');
    if (!r) return { ...DEFAULTS };
    return { egressMode: r.egress_mode, capabilityPolicy: r.capability_policy, maxRunCostUsd: r.max_run_cost_usd === null ? null : Number(r.max_run_cost_usd) };
  }

  settings(tenantId: string) {
    return this.p.db.tenant(tenantId, (q) => this.settingsQ(q));
  }

  async updateSettings(P: UserPrincipal, patch: Partial<GovernanceSettings>) {
    assertCan(P, 'policy:manage');
    return this.p.db.tenant(P.tenantId, async (q) => {
      const before = await this.settingsQ(q);
      const next = { ...before, ...patch };
      await q.q(
        `insert into governance_settings (tenant_id, egress_mode, capability_policy, max_run_cost_usd, updated_by, updated_at) values ($1, $2, $3, $4, $5, $6)
         on conflict (tenant_id) do update set egress_mode = excluded.egress_mode, capability_policy = excluded.capability_policy,
           max_run_cost_usd = excluded.max_run_cost_usd, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        [P.tenantId, next.egressMode, next.capabilityPolicy, next.maxRunCostUsd, P.userId, this.p.clock.now()],
      );
      await this.p.audit.record(q, { tenantId: P.tenantId, actorType: 'user', actorId: P.userId, action: 'governance.settings_changed', resourceType: 'tenant', resourceId: P.tenantId, details: { before, after: next } });
      return next;
    });
  }

  // ------------------------------------------------------------------------------------------ egress
  async listEgress(tenantId: string) {
    return this.p.db.tenant(tenantId, async (q) => camelAll(await q.q('select id, channel, pattern, note, created_by, created_at from egress_rules order by channel, pattern')));
  }

  async addEgressQ(q: Q, tenantId: string, userId: string | null, input: { channel: EgressChannel; pattern: string; note?: string }) {
    if (!EGRESS_CHANNELS.includes(input.channel)) throw new PlatformError('VALIDATION_FAILED', `unknown channel ${input.channel}`);
    const pattern = input.pattern.trim().toLowerCase();
    const err = validateEgressPattern(input.channel, pattern);
    if (err) throw new PlatformError('VALIDATION_FAILED', `${input.channel} pattern "${input.pattern}": ${err}`);
    const exists = await q.one('select 1 from egress_rules where channel = $1 and pattern = $2', [input.channel, pattern]);
    if (exists) throw new PlatformError('CONFLICT', `an ${input.channel} rule for "${pattern}" already exists`);
    const row = await q.one(
      'insert into egress_rules (tenant_id, channel, pattern, note, created_by) values ($1, $2, $3, $4, $5) returning id, channel, pattern, note, created_at',
      [tenantId, input.channel, pattern, input.note ?? '', userId],
    );
    await this.p.audit.record(q, { tenantId, actorType: userId ? 'user' : 'system', actorId: userId ?? 'system', action: 'egress.rule_added', resourceType: 'egress_rule', resourceId: row!.id, details: { channel: input.channel, pattern, note: input.note ?? '' } });
    return camelAll([row!])[0];
  }

  async addEgress(P: UserPrincipal, input: { channel: EgressChannel; pattern: string; note?: string }) {
    assertCan(P, 'policy:manage');
    return this.p.db.tenant(P.tenantId, (q) => this.addEgressQ(q, P.tenantId, P.userId, input));
  }

  async removeEgress(P: UserPrincipal, id: string) {
    assertCan(P, 'policy:manage');
    return this.p.db.tenant(P.tenantId, async (q) => {
      const row = await q.one('delete from egress_rules where id = $1 returning channel, pattern', [id]);
      if (!row) throw new PlatformError('NOT_FOUND', 'egress rule not found');
      await this.p.audit.record(q, { tenantId: P.tenantId, actorType: 'user', actorId: P.userId, action: 'egress.rule_removed', resourceType: 'egress_rule', resourceId: id, details: row });
      return { removed: true };
    });
  }

  /** Tool gateway dependency: which destinations of one call no rule admits, and whether that blocks the call. */
  async checkEgress(tenantId: string, target: EgressTarget): Promise<EgressVerdict> {
    if (this.p.faults.policyStoreDown) throw new Error('egress rule store unreachable (injected fault)');
    return this.p.db.tenant(tenantId, async (q) => {
      const settings = await this.settingsQ(q);
      const rules = await q.q<{ pattern: string }>('select pattern from egress_rules where channel = $1', [target.channel]);
      const patterns = rules.map((r) => r.pattern);
      return { mode: settings.egressMode, unlisted: target.destinations.filter((d) => !matchEgress(target.channel, d, patterns)) };
    });
  }

  // ------------------------------------------------------------------------------------------ spend scopes
  /** Model gateway dependency: remaining budget of the workspace (team) and of the run the call belongs to. */
  async scopedBudgets(req: ModelRequest): Promise<Array<{ scope: string; remainingUsd: number }>> {
    const { workspaceId, runId } = req.attribution;
    if (!workspaceId && !runId) return [];
    return this.p.db.tenant(req.tenantId, async (q) => {
      const out: Array<{ scope: string; remainingUsd: number }> = [];
      if (workspaceId) {
        const ws = await q.one('select name, monthly_model_budget_usd from workspaces where id = $1', [workspaceId]);
        if (ws && ws.monthly_model_budget_usd !== null) {
          const spent = await q.one<{ s: number }>(
            `select coalesce(sum(cost_usd), 0)::float8 as s from usage_events where kind = 'model' and workspace_id = $1 and at >= $2`,
            [workspaceId, this.monthStart()],
          );
          out.push({ scope: `workspace "${ws.name}" (monthly budget USD ${Number(ws.monthly_model_budget_usd)})`, remainingUsd: Number(ws.monthly_model_budget_usd) - (spent?.s ?? 0) });
        }
      }
      if (runId) {
        const s = await this.settingsQ(q);
        if (s.maxRunCostUsd !== null) {
          const run = await q.one<{ cost_usd: string }>('select cost_usd from workflow_runs where id = $1', [runId]);
          if (run) out.push({ scope: `run ${runId.slice(0, 8)} (cap USD ${s.maxRunCostUsd} per run)`, remainingUsd: s.maxRunCostUsd - Number(run.cost_usd) });
        }
      }
      return out;
    });
  }

  async setWorkspaceBudget(P: UserPrincipal, workspaceId: string, monthlyModelBudgetUsd: number | null) {
    assertCan(P, 'workspace:manage');
    return this.p.db.tenant(P.tenantId, async (q) => {
      const row = await q.one('update workspaces set monthly_model_budget_usd = $2 where id = $1 returning id, name, monthly_model_budget_usd', [workspaceId, monthlyModelBudgetUsd]);
      if (!row) throw new PlatformError('NOT_FOUND', 'workspace not found');
      await this.p.audit.record(q, { tenantId: P.tenantId, actorType: 'user', actorId: P.userId, action: 'workspace.budget_changed', resourceType: 'workspace', resourceId: workspaceId, details: { monthlyModelBudgetUsd } });
      return camelAll([row])[0];
    });
  }

  // ------------------------------------------------------------------------------------------ capability profile
  /**
   * Rule of Two profile of one agent definition. Policy rules are passed in (loaded before the transaction) so the
   * check runs on the caller's connection: each tool is evaluated for this agent with no input, which is what an
   * agent can do without any condition in its favour.
   */
  async capabilities(q: Q, tenantId: string, agentId: string, spec: AgentSpec, rules: PolicyRule[], seen: Set<string> = new Set()): Promise<CapabilityProfile> {
    seen.add(agentId);
    const tools: CapabilityTool[] = [];
    for (const ref of spec.tools) {
      const dot = ref.indexOf('.');
      const conn = await q.one('select id, name, connector_id from connections where name = $1', [ref.slice(0, dot)]);
      const connector = conn && CONNECTOR_MAP[conn.connector_id];
      const action = connector?.actions.find((a) => a.id === ref.slice(dot + 1));
      if (!conn || !connector || !action) continue;
      const decision = evaluatePolicies(
        {
          tenantId,
          principal: { type: 'Agent', id: agentId, attrs: { tenantId, allowedTools: spec.tools } },
          action: { id: `${connector.id}.${action.id}`, groups: [connector.id, `risk:${action.risk}`] },
          resource: { type: 'Connection', id: conn.id, attrs: { tenantId, connector: connector.id, name: conn.name } },
          context: { input: {}, risk: action.risk },
        },
        rules,
      );
      tools.push({ ref, risk: action.risk, gate: decision.effect, egress: action.egress?.channel });
    }
    const workflowTools: Array<{ id: string; name: string }> = [];
    for (const wid of spec.workflowTools) {
      const w = await q.one('select id, name from workflows where id = $1', [wid]);
      workflowTools.push({ id: wid, name: w?.name ?? wid });
    }
    const subAgents: Array<{ id: string; name: string; profile: CapabilityProfile | null }> = [];
    for (const sid of spec.subAgents) {
      const s = await q.one(`select a.name, v.spec from agents a join agent_versions v on v.agent_id = a.id and v.version = a.published_version where a.id = $1`, [sid]);
      if (!s || seen.has(sid) || seen.size > 5) {
        subAgents.push({ id: sid, name: s?.name ?? sid, profile: null });
        continue;
      }
      const sub = AgentSpecSchema.safeParse(s.spec);
      subAgents.push({ id: sid, name: s.name, profile: sub.success ? await this.capabilities(q, tenantId, sid, sub.data, rules, new Set(seen)) : null });
    }
    return assessCapabilities({ knowledge: spec.knowledge.enabled, tools, workflowTools, subAgents });
  }

  /** Profile of an agent's draft (what publishing would check) and of its published version. */
  async agentCapabilities(P: UserPrincipal, agentId: string) {
    const rules = await this.p.policies.rules(P.tenantId);
    return this.p.db.tenant(P.tenantId, async (q) => {
      const a = await q.one('select id, workspace_id, draft_spec, published_version from agents where id = $1', [agentId]);
      if (!a) throw new PlatformError('NOT_FOUND', 'agent not found');
      assertCan(P, 'agent:read', a.workspace_id);
      const settings = await this.settingsQ(q);
      const draft = AgentSpecSchema.safeParse(a.draft_spec);
      const published = a.published_version ? await q.one('select spec from agent_versions where agent_id = $1 and version = $2', [agentId, a.published_version]) : null;
      const pub = published ? AgentSpecSchema.safeParse(published.spec) : null;
      return {
        capabilityPolicy: settings.capabilityPolicy,
        draft: draft.success ? await this.capabilities(q, P.tenantId, agentId, draft.data, rules) : null,
        published: pub?.success ? await this.capabilities(q, P.tenantId, agentId, pub.data, rules) : null,
      };
    });
  }

  // ------------------------------------------------------------------------------------------ review
  private monthStart() {
    const now = this.p.clock.now();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  }

  /**
   * The "review" step of the loop: per agent, what it is granted against what it used in the last 30 days, what was
   * refused, what it cost and its Rule of Two profile; plus egress attempts and workspace spend against budget.
   * Everything here comes from the ledger, the audit trail and the usage meter: nothing new is collected for it.
   */
  async review(P: UserPrincipal) {
    assertCan(P, 'audit:read');
    const rules = await this.p.policies.rules(P.tenantId);
    const since = new Date(this.p.clock.now().getTime() - REVIEW_DAYS * 86_400_000);
    return this.p.db.tenant(P.tenantId, async (q) => {
      const settings = await this.settingsQ(q);
      const agents = await q.q(
        `select a.id, a.name, a.status, a.published_version, a.draft_spec, w.name as workspace, v.spec as published_spec
           from agents a join workspaces w on w.id = a.workspace_id
           left join agent_versions v on v.agent_id = a.id and v.version = a.published_version
          order by w.name, a.name`,
      );
      const used = await q.q(
        `select principal->>'id' as agent_id, tool_ref, count(*)::int as calls from tool_invocations
          where principal->>'type' = 'Agent' and status <> 'pending' and created_at >= $1 group by 1, 2`,
        [since],
      );
      const refused = await q.q(
        `select actor_id as agent_id, action, details from audit_events
          where actor_type = 'Agent' and action in ('tool.denied', 'egress.denied') and at >= $1 order by id desc limit 500`,
        [since],
      );
      const cost = await q.q(`select agent_id, sum(cost_usd)::float8 as cost_usd, count(*)::int as model_calls from usage_events where kind = 'model' and agent_id is not null and at >= $1 group by 1`, [since]);
      const runs = await q.q(`select agent_id, count(*)::int as runs, max(created_at) as last_run from agent_runs where created_at >= $1 group by 1`, [since]);

      const agentRows = [];
      const recommendations: Array<{ kind: string; subject: string; text: string }> = [];
      for (const a of agents) {
        const parsed = AgentSpecSchema.safeParse(a.published_spec ?? a.draft_spec);
        if (!parsed.success) continue;
        const spec = parsed.data;
        const usedTools = used.filter((u) => u.agent_id === a.id);
        const usedRefs = new Set(usedTools.map((u) => u.tool_ref));
        const unused = spec.tools.filter((t) => !usedRefs.has(t));
        const denials = refused.filter((r) => r.agent_id === a.id);
        const profile = await this.capabilities(q, P.tenantId, a.id, spec, rules);
        const c = cost.find((x) => x.agent_id === a.id);
        const r = runs.find((x) => x.agent_id === a.id);
        agentRows.push({
          id: a.id,
          name: a.name,
          workspace: a.workspace,
          status: a.status,
          version: a.published_version,
          granted: spec.tools,
          used: usedTools.map((u) => ({ toolRef: u.tool_ref, calls: u.calls })),
          unused,
          refusals: denials.length,
          recentRefusals: denials.slice(0, 5).map((d) => ({ action: d.action, toolRef: d.details?.toolRef, reason: d.details?.reason ?? (d.details?.decision?.reasons ?? []).join('; ') })),
          costUsd: c?.cost_usd ?? 0,
          modelCalls: c?.model_calls ?? 0,
          runs: r?.runs ?? 0,
          lastRun: r?.last_run ?? null,
          capabilities: profile,
        });
        if (!profile.ruleOfTwo) recommendations.push({ kind: 'rule_of_two', subject: a.name, text: `${profile.summary} Gate those actions with an approval policy, or split the agent so one part reads untrusted input and another acts.` });
        if ((r?.runs ?? 0) > 0 && unused.length) recommendations.push({ kind: 'unused_grant', subject: a.name, text: `Granted but not used in ${REVIEW_DAYS} days: ${unused.join(', ')}. Remove them to shrink what a hijacked run could do.` });
        if (denials.length >= 3) recommendations.push({ kind: 'refusals', subject: a.name, text: `${denials.length} refused calls in ${REVIEW_DAYS} days: check the instructions, or look for injected input.` });
      }

      const egress = await q.q(
        `select action, details->>'channel' as channel, jsonb_array_elements_text(coalesce(details->'destinations', '[]'::jsonb)) as destination, count(*)::int as attempts, max(at) as last_at
           from audit_events where action in ('egress.denied', 'egress.unlisted') and at >= $1
          group by 1, 2, 3 order by 4 desc limit 50`,
        [since],
      );
      for (const e of egress.filter((x) => x.action === 'egress.unlisted')) {
        recommendations.push({ kind: 'egress', subject: `${e.channel}: ${e.destination}`, text: `Sent ${e.attempts} time(s) without a matching rule (monitor mode). Add a rule if it is expected, before switching egress to enforce.` });
      }

      const monthStart = this.monthStart();
      const workspaces = await q.q(
        `select w.id, w.name, w.monthly_model_budget_usd::float8 as budget_usd,
                coalesce((select sum(u.cost_usd) from usage_events u where u.kind = 'model' and u.workspace_id = w.id and u.at >= $1), 0)::float8 as spent_usd
           from workspaces w order by w.name`,
        [monthStart],
      );
      for (const w of workspaces) {
        if (w.budget_usd !== null && w.spent_usd >= 0.8 * w.budget_usd) recommendations.push({ kind: 'budget', subject: w.name, text: `USD ${w.spent_usd.toFixed(2)} of USD ${w.budget_usd.toFixed(2)} spent this month.` });
      }

      return {
        windowDays: REVIEW_DAYS,
        generatedAt: this.p.clock.now().toISOString(),
        settings,
        agents: agentRows,
        egress: camelAll(egress),
        workspaces: camelAll(workspaces),
        recommendations,
      };
    });
  }
}
