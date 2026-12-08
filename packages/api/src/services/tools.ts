import {
  PlatformError,
  ToolGateway,
  type AgentToolDescriptor,
  type ResolvedTool,
  type ToolCall,
  type ToolResult,
} from '@platform/core';
import { CONNECTOR_MAP, CONNECTORS } from '../connectors/catalog';
import { camelAll, j, type Q } from '../db';
import type { Platform } from '../platform';

/**
 * Integration service: connection management (registry vs. credentials vs. execution are separate) and
 * the wiring of the core ToolGateway to platform adapters.
 */
export class ToolService {
  readonly gateway: ToolGateway;
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(private readonly p: Platform) {
    this.gateway = new ToolGateway({
      resolve: (tenantId, ref) => this.resolve(tenantId, ref),
      decide: (req) => p.policies.decide(req),
      approvals: {
        find: (tenantId, hash, approvalId) => p.approvals.findForAction(tenantId, hash, approvalId),
        request: (input) => p.approvals.requestForAction(input),
        markExecuted: (tenantId, id, result) => p.approvals.markExecuted(tenantId, id, result),
      },
      ledger: {
        get: async (tenantId, key) => {
          const row = await p.db.tenant(tenantId, (q) => q.one('select * from tool_invocations where idempotency_key = $1', [key]));
          return row
            ? {
                tenantId,
                idempotencyKey: key,
                toolRef: row.tool_ref,
                connectionId: row.connection_id,
                inputHash: row.input_hash,
                status: row.status,
                output: row.output,
                error: row.error,
                decision: row.decision,
                principal: row.principal,
                durationMs: row.duration_ms,
              }
            : null;
        },
        // Atomic reservation: wins the insert, or takes over a reservation older than the stale window (its
        // executor crashed; connector calls time out long before that).
        reserve: (e) =>
          p.db.tenant(e.tenantId, async (q) => {
            const now = p.clock.now();
            const row = await q.one(
              `insert into tool_invocations (tenant_id, idempotency_key, tool_ref, connection_id, principal, input_hash, status, decision, created_at)
               values ($1, $2, $3, $4, $5::jsonb, $6, 'pending', $7::jsonb, $8)
               on conflict (tenant_id, idempotency_key) do update set created_at = excluded.created_at
                 where tool_invocations.status = 'pending' and tool_invocations.created_at < $9
               returning id`,
              [e.tenantId, e.idempotencyKey, e.toolRef, e.connectionId, j(e.principal), e.inputHash, j(e.decision), now, new Date(now.getTime() - 5 * 60_000)],
            );
            return Boolean(row);
          }),
        // Completes the reservation; a completed entry is never overwritten.
        put: (e) =>
          p.db.tenant(e.tenantId, (q) =>
            q.q(
              `insert into tool_invocations (tenant_id, idempotency_key, tool_ref, connection_id, principal, input_hash, status, decision, output, error, duration_ms)
               values ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11)
               on conflict (tenant_id, idempotency_key) do update
                 set status = excluded.status, output = excluded.output, error = excluded.error, duration_ms = excluded.duration_ms
                 where tool_invocations.status = 'pending'`,
              [e.tenantId, e.idempotencyKey, e.toolRef, e.connectionId, j(e.principal), e.inputHash, e.status, j(e.decision), j(e.output), j(e.error), e.durationMs],
            ),
          ).then(() => undefined),
        release: (tenantId, key) =>
          p.db.tenant(tenantId, (q) => q.q(`delete from tool_invocations where idempotency_key = $1 and status = 'pending'`, [key])).then(() => undefined),
      },
      credentials: async (tenantId, ref) => {
        if (!ref) return {};
        if (p.faults.secretStoreDown) throw new Error('secret store unavailable (injected outage)');
        return p.secrets.get(tenantId, ref);
      },
      execute: (tool, input, credential, opts) => p.sandbox.execute(tool, input, credential, `${opts.tenantId}:${opts.idempotencyKey}`),
      allowRate: async (tenantId, toolRef) => this.takeToken(`${tenantId}:${toolRef}`, 120),
      egress: (tenantId, target) => p.controls.checkEgress(tenantId, target),
      audit: (e) =>
        p.audit.recordTx({
          tenantId: e.tenantId,
          actorType: e.actor.type,
          actorId: e.actor.id,
          action: e.action,
          resourceType: 'connection',
          resourceId: e.resourceId,
          outcome: e.outcome,
          details: e.details,
          correlationId: e.correlationId,
        }),
      usage: (e) =>
        p.usage.recordTx({
          tenantId: e.tenantId,
          kind: 'tool',
          quantity: 1,
          unit: 'call',
          workspaceId: e.call.attribution.workspaceId,
          userId: e.call.attribution.userId,
          agentId: e.call.attribution.agentId,
          workflowId: e.call.attribution.workflowId,
          runId: e.call.attribution.runId,
          details: { toolRef: e.toolRef, durationMs: e.durationMs, status: e.status },
        }),
      now: () => p.clock.now().getTime(),
    });
  }

  invoke(call: ToolCall): Promise<ToolResult> {
    return this.gateway.invoke(call);
  }

  preview(call: Parameters<ToolGateway['preview']>[0]) {
    return this.gateway.preview(call);
  }

  private takeToken(key: string, perMinute: number): boolean {
    const now = this.p.clock.now().getTime();
    const b = this.buckets.get(key) ?? { tokens: perMinute, at: now };
    b.tokens = Math.min(perMinute, b.tokens + ((now - b.at) / 60_000) * perMinute);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    this.buckets.set(key, b);
    return true;
  }

  async resolve(tenantId: string, toolRef: string): Promise<ResolvedTool | null> {
    const dot = toolRef.indexOf('.');
    if (dot < 1) return null;
    const name = toolRef.slice(0, dot);
    const actionId = toolRef.slice(dot + 1);
    const conn = await this.p.db.tenant(tenantId, (q) => q.one("select * from connections where name = $1 and status = 'active'", [name]));
    if (!conn) return null;
    const connector = CONNECTOR_MAP[conn.connector_id];
    const action = connector?.actions.find((a) => a.id === actionId);
    if (!connector || !action) return null;
    return { connection: { id: conn.id, name: conn.name, connectorId: conn.connector_id, secretRef: conn.secret_ref, config: conn.config ?? {} }, connector, action };
  }

  /** Tool descriptors handed to the model: provider-safe names, never credentials. */
  async describe(tenantId: string, toolRefs: string[]): Promise<AgentToolDescriptor[]> {
    const out: AgentToolDescriptor[] = [];
    for (const ref of toolRefs) {
      const t = await this.resolve(tenantId, ref);
      if (!t) continue;
      out.push({
        modelName: ref.replace('.', '__'),
        toolRef: ref,
        kind: 'connector',
        description: `${t.action.description} [${t.connector.name}; risk: ${t.action.risk}]`,
        inputSchema: t.action.inputSchema,
        risk: t.action.risk,
      });
    }
    return out;
  }

  async listConnections(tenantId: string) {
    return this.p.db.tenant(tenantId, async (q) => {
      const rows = await q.q('select id, connector_id, name, workspace_id, config, status, created_at, (secret_ref is not null) as has_credential from connections order by name');
      return camelAll(rows).map((c) => ({ ...c, connector: CONNECTOR_MAP[c.connectorId as string] }));
    });
  }

  catalog() {
    return CONNECTORS;
  }

  async createConnection(
    q: Q,
    tenantId: string,
    userId: string | null,
    input: { connectorId: string; name: string; credential?: Record<string, string>; config?: Record<string, unknown>; workspaceId?: string | null },
    secretRef?: string | null,
  ) {
    const connector = CONNECTOR_MAP[input.connectorId];
    if (!connector) throw new PlatformError('VALIDATION_FAILED', `unknown connector ${input.connectorId}`);
    // FKs are checked without RLS: the workspace must be visible in this tenant.
    if (input.workspaceId && !(await q.one('select 1 from workspaces where id = $1', [input.workspaceId]))) throw new PlatformError('NOT_FOUND', 'workspace not found');
    const exists = await q.one('select 1 from connections where name = $1', [input.name]);
    if (exists) throw new PlatformError('CONFLICT', `connection "${input.name}" already exists`);
    const row = await q.one(
      `insert into connections (tenant_id, connector_id, name, workspace_id, secret_ref, config, created_by) values ($1, $2, $3, $4, $5, $6::jsonb, $7)
       returning id, connector_id, name, workspace_id, config, status, created_at`,
      [tenantId, input.connectorId, input.name, input.workspaceId ?? null, secretRef ?? null, j(input.config ?? {}), userId],
    );
    await this.p.audit.record(q, { tenantId, actorType: 'user', actorId: userId ?? 'system', action: 'connection.created', resourceType: 'connection', resourceId: row!.id, details: { connectorId: input.connectorId, name: input.name } });
    return row!;
  }
}
