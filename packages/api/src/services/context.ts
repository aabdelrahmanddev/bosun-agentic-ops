import { PlatformError, assertCan, type ContextSnippet, type UserPrincipal } from '@platform/core';
import { camelAll } from '../db';
import type { Platform } from '../platform';

const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'you', 'your', 'have', 'has', 'not', 'but', 'all', 'any', 'can', 'our', 'out', 'into', 'per']);

/**
 * Business context provider (POC implementation: Postgres full-text search over tenant knowledge, RLS-scoped,
 * workspace-filtered). Production adapters: AWS Context (MCP, identity-scoped) or a per-tenant Bedrock
 * Knowledge Base. The harness only sees the ContextSnippet port, so the provider is replaceable.
 */
export class ContextService {
  constructor(private readonly p: Platform) {}

  async retrieve(tenantId: string, workspaceId: string | null, query: string, topK: number, tags: string[] = []): Promise<ContextSnippet[]> {
    if (this.p.faults.contextDown) throw new PlatformError('CONTEXT_UNAVAILABLE', 'knowledge store unreachable (injected fault)', { retryable: true });
    const words = [...new Set((query.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter((w) => !STOP.has(w)))].slice(0, 16);
    if (!words.length) return [];
    const tsq = words.join(' | ');
    const rows = await this.p.db.tenant(tenantId, (q) =>
      q.q(
        `select id, title, body, source, ts_rank(tsv, to_tsquery('english', $1))::float8 as score
           from knowledge_docs
          where tsv @@ to_tsquery('english', $1)
            and (workspace_id is null or workspace_id = $2)
            and (cardinality($3::text[]) = 0 or tags && $3::text[])
          order by score desc limit $4`,
        [tsq, workspaceId, tags, topK],
      ),
    );
    return rows.map((r) => ({ id: r.id, title: r.title, text: r.body, source: `kb:${r.source}`, score: r.score }));
  }

  async list(principal: UserPrincipal) {
    assertCan(principal, 'knowledge:read');
    return this.p.db.tenant(principal.tenantId, async (q) => camelAll(await q.q('select id, workspace_id, title, body, tags, source, created_at from knowledge_docs order by created_at desc')));
  }

  async create(principal: UserPrincipal, input: { title: string; body: string; tags?: string[]; workspaceId?: string | null; source?: string }) {
    assertCan(principal, 'knowledge:write', input.workspaceId);
    return this.p.db.tenant(principal.tenantId, async (q) => {
      // FKs are checked without RLS: the workspace must be visible in this tenant.
      if (input.workspaceId && !(await q.one('select 1 from workspaces where id = $1', [input.workspaceId]))) throw new PlatformError('NOT_FOUND', 'workspace not found');
      const row = await q.one(
        'insert into knowledge_docs (tenant_id, workspace_id, title, body, tags, source) values ($1, $2, $3, $4, $5, $6) returning id, title, tags, source, created_at',
        [principal.tenantId, input.workspaceId ?? null, input.title, input.body, input.tags ?? [], input.source ?? 'manual'],
      );
      await this.p.audit.record(q, { tenantId: principal.tenantId, actorType: 'user', actorId: principal.userId, action: 'knowledge.created', resourceType: 'knowledge', resourceId: row!.id });
      return row;
    });
  }
}
