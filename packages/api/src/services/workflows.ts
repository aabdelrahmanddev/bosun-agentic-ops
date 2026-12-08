import { randomBytes } from 'node:crypto';
import {
  NODE_TYPE_MAP,
  PlatformError,
  assertCan,
  compileWorkflow,
  hashOf,
  isUuid,
  validateWorkflow,
  type AgentPin,
  type ExecutionPlan,
  type UserPrincipal,
  type ValidationIssue,
  type WorkflowDefinition,
  type WorkflowPin,
} from '@platform/core';
import { CONNECTOR_MAP } from '../connectors/catalog';
import { camel, camelAll, j, type Q, type Row } from '../db';
import type { Platform } from '../platform';

export const EMPTY_DEFINITION: WorkflowDefinition = {
  schemaVersion: 1,
  nodes: [{ id: 'start', type: 'trigger.manual', name: 'Start', config: {}, position: { x: 80, y: 160 } }],
  edges: [],
};

/**
 * Workflow definitions (control plane). The draft is freely editable; publishing validates structure AND tenant
 * references (agents, sub-workflows, connections, actions), pins every reference to an exact version and stores an
 * immutable execution plan. The engine only ever runs a plan.
 */
export class WorkflowService {
  constructor(private readonly p: Platform) {}

  async list(principal: UserPrincipal, workspaceId?: string) {
    assertCan(principal, 'workflow:read', workspaceId);
    return this.p.db.tenant(principal.tenantId, async (q) =>
      camelAll(
        await q.q(
          `select w.id, w.workspace_id, w.name, w.description, w.status, w.published_version, w.callable_by_agents, w.updated_at, w.created_at,
                  w.draft_definition->'nodes'->0->>'type' as trigger_type, jsonb_array_length(w.draft_definition->'nodes') as node_count,
                  (select count(*)::int from workflow_runs r where r.workflow_id = w.id) as run_count,
                  (select max(r.created_at) from workflow_runs r where r.workflow_id = w.id) as last_run_at
             from workflows w where ($1::uuid is null or w.workspace_id = $1) order by w.name`,
          [workspaceId ?? null],
        ),
      ),
    );
  }

  async get(principal: UserPrincipal, id: string) {
    assertCan(principal, 'workflow:read');
    return this.p.db.tenant(principal.tenantId, async (q) => {
      const w = await q.one('select * from workflows where id = $1', [id]);
      if (!w) throw new PlatformError('NOT_FOUND', 'workflow not found');
      const versions = await q.q('select id, version, definition_hash, changelog, created_by, created_at from workflow_versions where workflow_id = $1 order by version desc', [id]);
      const endpoints = await q.q('select kind, token, created_at from webhook_endpoints where workflow_id = $1', [id]);
      return {
        ...camel(w),
        versions: camelAll(versions),
        endpoints: endpoints.map((e) => ({ kind: e.kind, url: this.endpointUrl(e.kind, e.token), createdAt: e.created_at })),
      };
    });
  }

  private endpointUrl(kind: string, token: string) {
    return `${this.p.config.publicBaseUrl}/hooks/${kind === 'email' ? 'email/' : ''}${token}`;
  }

  async getVersion(principal: UserPrincipal, id: string, version: number) {
    assertCan(principal, 'workflow:read');
    const row = await this.p.db.tenant(principal.tenantId, (q) => q.one('select * from workflow_versions where workflow_id = $1 and version = $2', [id, version]));
    if (!row) throw new PlatformError('NOT_FOUND', 'version not found');
    return camel(row);
  }

  async create(principal: UserPrincipal, input: { workspaceId: string; name: string; description?: string; definition?: unknown; callableByAgents?: boolean }) {
    assertCan(principal, 'workflow:write', input.workspaceId);
    const def = (input.definition ?? EMPTY_DEFINITION) as WorkflowDefinition;
    return this.p.db.tenant(principal.tenantId, async (q) => {
      const ws = await q.one('select 1 from workspaces where id = $1', [input.workspaceId]);
      if (!ws) throw new PlatformError('NOT_FOUND', 'workspace not found');
      const row = await q.one(
        `insert into workflows (tenant_id, workspace_id, name, description, owner_id, draft_definition, callable_by_agents) values ($1, $2, $3, $4, $5, $6::jsonb, $7) returning *`,
        [principal.tenantId, input.workspaceId, input.name, input.description ?? '', principal.userId, j(def), Boolean(input.callableByAgents)],
      );
      await this.p.audit.record(q, { tenantId: principal.tenantId, actorType: 'user', actorId: principal.userId, action: 'workflow.created', resourceType: 'workflow', resourceId: row!.id, details: { name: input.name } });
      return camel(row);
    });
  }

  /** Save the draft. Invalid drafts are allowed (work in progress); validation results are returned for the editor. */
  async update(principal: UserPrincipal, id: string, input: { name?: string; description?: string; definition?: unknown; callableByAgents?: boolean }) {
    return this.p.db.tenant(principal.tenantId, async (q) => {
      const w = await q.one('select workspace_id from workflows where id = $1', [id]);
      if (!w) throw new PlatformError('NOT_FOUND', 'workflow not found');
      assertCan(principal, 'workflow:write', w.workspace_id);
      if (input.definition !== undefined) {
        const shape = validateWorkflow(input.definition);
        if (shape.issues.some((i) => i.code === 'SCHEMA')) throw new PlatformError('VALIDATION_FAILED', 'definition is not a workflow document', { details: shape.issues });
      }
      const row = await q.one(
        `update workflows set name = coalesce($2, name), description = coalesce($3, description), draft_definition = coalesce($4::jsonb, draft_definition),
                callable_by_agents = coalesce($5, callable_by_agents), updated_at = $6 where id = $1 returning *`,
        [id, input.name ?? null, input.description ?? null, input.definition === undefined ? null : j(input.definition), input.callableByAgents ?? null, this.p.clock.now()],
      );
      await this.p.audit.record(q, { tenantId: principal.tenantId, actorType: 'user', actorId: principal.userId, action: 'workflow.updated', resourceType: 'workflow', resourceId: id });
      const validation = await this.validateIn(q, row!, row!.draft_definition);
      return { ...camel(row), validation };
    });
  }

  async validate(principal: UserPrincipal, id: string, definition?: unknown) {
    assertCan(principal, 'workflow:read');
    return this.p.db.tenant(principal.tenantId, async (q) => {
      const w = await q.one('select * from workflows where id = $1', [id]);
      if (!w) throw new PlatformError('NOT_FOUND', 'workflow not found');
      return this.validateIn(q, w, definition ?? w.draft_definition);
    });
  }

  /** Structural validation (core) + tenant reference resolution (this service). */
  private async validateIn(q: Q, w: Row, definition: unknown): Promise<{ valid: boolean; issues: ValidationIssue[]; pins?: { agents: Record<string, AgentPin>; workflows: Record<string, WorkflowPin> } }> {
    const limits = await this.p.quota.limits(q);
    const structural = validateWorkflow(definition, { disabledNodeTypes: limits.disabled_node_types ?? [], maxNodes: limits.max_workflow_nodes });
    if (structural.issues.some((i) => i.code === 'SCHEMA')) return structural;
    const refs = await this.resolveReferences(q, w.id, definition as WorkflowDefinition);
    const issues = [...structural.issues, ...refs.issues];
    return { valid: !issues.some((i) => i.severity === 'error'), issues, pins: refs.pins };
  }

  async resolveReferences(q: Q, selfId: string, def: WorkflowDefinition) {
    const issues: ValidationIssue[] = [];
    const pins = { agents: {} as Record<string, AgentPin>, workflows: {} as Record<string, WorkflowPin> };
    const err = (nodeId: string, message: string) => issues.push({ severity: 'error', code: 'BAD_REFERENCE', message, nodeId });
    for (const n of def.nodes) {
      const c = n.config ?? {};
      if (n.type === 'ai.agent' && typeof c.agentId === 'string') {
        const a = isUuid(c.agentId)
          ? await q.one('select a.id, a.name, a.status, a.published_version, v.id as version_id from agents a left join agent_versions v on v.agent_id = a.id and v.version = a.published_version where a.id = $1', [c.agentId])
          : undefined;
        if (!a) err(n.id, `agent ${c.agentId} not found`);
        else if (!a.published_version) err(n.id, `agent "${a.name}" has no published version`);
        else if (a.status === 'deprecated') err(n.id, `agent "${a.name}" is deprecated`);
        else pins.agents[a.id] = { agentId: a.id, agentVersionId: a.version_id, version: a.published_version };
      }
      if ((n.type === 'flow.subworkflow' || n.type === 'logic.loop') && typeof c.workflowId === 'string') {
        if (c.workflowId === selfId) {
          err(n.id, 'a workflow cannot call itself');
          continue;
        }
        const t = isUuid(c.workflowId)
          ? await q.one('select w.id, w.name, w.published_version, v.id as version_id, v.plan from workflows w left join workflow_versions v on v.workflow_id = w.id and v.version = w.published_version where w.id = $1', [c.workflowId])
          : undefined;
        if (!t) err(n.id, `workflow ${c.workflowId} not found`);
        else if (!t.published_version) err(n.id, `workflow "${t.name}" has no published version`);
        else if (Object.keys((t.plan as ExecutionPlan).pins?.workflows ?? {}).includes(selfId)) err(n.id, `"${t.name}" calls this workflow: cycle`);
        else pins.workflows[t.id] = { workflowId: t.id, workflowVersionId: t.version_id, version: t.published_version };
      }
      if ((n.type === 'integration.action' || n.type === 'integration.http') && typeof c.connection === 'string') {
        const conn = await q.one(`select connector_id, status from connections where name = $1`, [c.connection]);
        if (!conn) {
          err(n.id, `no connection named "${c.connection}"`);
          continue;
        }
        if (conn.status !== 'active') err(n.id, `connection "${c.connection}" is disabled`);
        const connector = CONNECTOR_MAP[conn.connector_id];
        const actionId = n.type === 'integration.http' ? 'request' : String(c.action);
        if (n.type === 'integration.http' && conn.connector_id !== 'http') err(n.id, `connection "${c.connection}" is not an HTTP connection`);
        else if (!connector?.actions.some((a) => a.id === actionId)) err(n.id, `connector ${conn.connector_id} has no action "${actionId}"`);
      }
    }
    return { issues, pins };
  }

  /** Used by the engine for editor test runs of the current draft. */
  async compileDraft(q: Q, w: Row): Promise<{ plan?: ExecutionPlan; issues: ValidationIssue[] }> {
    const v = await this.validateIn(q, w, w.draft_definition);
    if (!v.valid) return { issues: v.issues };
    return { plan: compileWorkflow(w.draft_definition as WorkflowDefinition, v.pins), issues: v.issues };
  }

  async publish(principal: UserPrincipal, id: string, changelog = '', definitionOverride?: WorkflowDefinition) {
    const res = await this.p.db.tenant(principal.tenantId, async (q) => {
      const w = await q.one('select * from workflows where id = $1 for update', [id]);
      if (!w) throw new PlatformError('NOT_FOUND', 'workflow not found');
      assertCan(principal, 'workflow:publish', w.workspace_id);
      const def = (definitionOverride ?? w.draft_definition) as WorkflowDefinition;
      const v = await this.validateIn(q, w, def);
      if (!v.valid) throw new PlatformError('VALIDATION_FAILED', 'workflow has validation errors', { details: v.issues });
      const plan = compileWorkflow(def, v.pins);
      const last = await q.one('select max(version)::int as v from workflow_versions where workflow_id = $1', [id]);
      const version = (last?.v ?? 0) + 1;
      const row = await q.one(
        `insert into workflow_versions (tenant_id, workflow_id, version, definition, plan, definition_hash, changelog, created_by) values ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8) returning id, version, created_at`,
        [principal.tenantId, id, version, j(def), j(plan), hashOf(def), changelog, principal.userId],
      );
      await q.q(`update workflows set published_version = $2, status = 'published', updated_at = $3 where id = $1`, [id, version, this.p.clock.now()]);
      await this.p.audit.record(q, { tenantId: principal.tenantId, actorType: 'user', actorId: principal.userId, action: 'workflow.published', resourceType: 'workflow', resourceId: id, details: { version, changelog, pins: v.pins } });
      const needsEndpoint = plan.triggerType === 'trigger.webhook' || plan.triggerType === 'trigger.email';
      const existing = needsEndpoint ? await q.one('select token from webhook_endpoints where workflow_id = $1', [id]) : undefined;
      return { versionId: row!.id as string, version, warnings: v.issues.filter((i) => i.severity === 'warning'), triggerType: plan.triggerType, needsEndpoint: needsEndpoint && !existing };
    });
    let endpoint: { kind: string; url: string; token: string; signingSecret: string } | undefined;
    if (res.needsEndpoint) endpoint = await this.createEndpoint(principal.tenantId, id, res.triggerType === 'trigger.email' ? 'email' : 'webhook', principal.userId);
    return { workflowId: id, versionId: res.versionId, version: res.version, warnings: res.warnings, endpoint };
  }

  async rollback(principal: UserPrincipal, id: string, toVersion: number) {
    const old = await this.p.db.tenant(principal.tenantId, (q) => q.one('select definition from workflow_versions where workflow_id = $1 and version = $2', [id, toVersion]));
    if (!old) throw new PlatformError('NOT_FOUND', `version ${toVersion} not found`);
    return this.publish(principal, id, `rollback to v${toVersion}`, old.definition);
  }

  /** Inbound endpoint (webhook / email). The signing secret is shown exactly once; only a secret reference is stored. */
  async createEndpoint(tenantId: string, workflowId: string, kind: 'webhook' | 'email', userId: string | null, rotate = false) {
    const signingSecret = `whsec_${randomBytes(24).toString('base64url')}`;
    const ref = await this.p.secrets.put(tenantId, 'webhook', { signingSecret });
    const token = randomBytes(18).toString('base64url');
    await this.p.db.tenant(tenantId, async (q) => {
      if (rotate) await q.q('delete from webhook_endpoints where workflow_id = $1 and kind = $2', [workflowId, kind]);
      await q.q('insert into webhook_endpoints (tenant_id, workflow_id, kind, token, secret_ref) values ($1, $2, $3, $4, $5)', [tenantId, workflowId, kind, token, ref]);
      await this.p.audit.record(q, { tenantId, actorType: userId ? 'user' : 'system', actorId: userId ?? 'system', action: rotate ? 'endpoint.rotated' : 'endpoint.created', resourceType: 'workflow', resourceId: workflowId, details: { kind } });
    });
    return { kind, url: this.endpointUrl(kind, token), token, signingSecret };
  }

  async rotateEndpoint(principal: UserPrincipal, workflowId: string, kind: 'webhook' | 'email') {
    const w = await this.p.db.tenant(principal.tenantId, (q) => q.one('select workspace_id from workflows where id = $1', [workflowId]));
    if (!w) throw new PlatformError('NOT_FOUND', 'workflow not found');
    assertCan(principal, 'workflow:publish', w.workspace_id);
    return this.createEndpoint(principal.tenantId, workflowId, kind, principal.userId, true);
  }

  /** Webhook ingress resolution (system call site: the token is the only thing we know before tenant context exists). */
  async resolveEndpoint(token: string, kind: 'webhook' | 'email') {
    return this.p.db.system((q) => q.one<{ tenant_id: string; workflow_id: string; secret_ref: string }>(
      `select e.tenant_id, e.workflow_id, e.secret_ref
         from webhook_endpoints e join tenants t on t.id = e.tenant_id
        where e.token = $1 and e.kind = $2 and t.status = 'active'`, // suspended tenants: endpoints stop resolving
      [token, kind],
    ));
  }

  async run(principal: UserPrincipal, id: string, payload: unknown, opts: { draft?: boolean } = {}) {
    const w = await this.p.db.tenant(principal.tenantId, (q) => q.one('select workspace_id, draft_definition from workflows where id = $1', [id]));
    if (!w) throw new PlatformError('NOT_FOUND', 'workflow not found');
    assertCan(principal, 'workflow:run', w.workspace_id);
    const trigger = (w.draft_definition as WorkflowDefinition).nodes.find((n) => NODE_TYPE_MAP[n.type]?.isTrigger);
    const sample = trigger?.config?.sample;
    const r = await this.p.engine.startRun({
      tenantId: principal.tenantId,
      workflowId: id,
      draft: opts.draft,
      isTest: Boolean(opts.draft),
      triggerType: opts.draft ? 'test' : 'manual',
      payload: payload ?? sample ?? {},
      startedBy: principal.userId,
    });
    this.p.engine.kick();
    return r;
  }
}
