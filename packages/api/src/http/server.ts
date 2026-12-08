import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import cors from '@fastify/cors';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  PlatformError,
  assertCan,
  isUuid,
  nodeCatalog,
  permissionsFor,
  sha256,
  toErrorInfo,
  type PolicyEffect,
  type UserPrincipal,
} from '@platform/core';
import { CONNECTOR_MAP } from '../connectors/catalog';
import { camelAll } from '../db';
import type { Platform } from '../platform';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

const parse = <T>(schema: z.ZodType<T>, data: unknown): T => {
  const r = schema.safeParse(data ?? {});
  if (!r.success) throw new PlatformError('VALIDATION_FAILED', r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  return r.data;
};

const id = (req: FastifyRequest, key = 'id'): string => {
  const v = (req.params as Record<string, string>)[key];
  if (!isUuid(v)) throw new PlatformError('NOT_FOUND', `${key} not found`);
  return v;
};

/** HMAC-SHA256 over "<timestamp>.<raw body>", 5-minute replay window (same scheme as common webhook providers). */
export function signWebhook(secret: string, timestamp: number, rawBody: string) {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;
}

/** Content types served inline-safe from /api/documents; anything else is sent as application/octet-stream. */
const DOCUMENT_TYPES = new Set(['application/pdf', 'application/json', 'text/plain', 'text/csv', 'image/png', 'image/jpeg']);

export async function buildServer(
  p: Platform,
  opts: { logger?: boolean; webDist?: string; /** false for ROLE=api: engine steps run only in worker processes (ADR-0028) */ runsWorker?: boolean } = {},
): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ? { level: process.env.LOG_LEVEL ?? 'info', redact: ['req.headers.authorization', 'req.headers["x-signature"]'] } : false, bodyLimit: 2 * 1024 * 1024 });
  // Explicit allow-list in production; reflecting any origin is only acceptable for local development.
  await app.register(cors, { origin: process.env.CORS_ORIGIN?.split(',') ?? (process.env.NODE_ENV === 'production' ? false : true) });

  // Keep the raw body: webhook signatures are computed over the exact bytes received.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    req.rawBody = body as string;
    try {
      done(null, body ? JSON.parse(body as string) : {});
    } catch {
      done(new PlatformError('BAD_REQUEST', 'invalid JSON body'), undefined);
    }
  });

  app.setErrorHandler((err, req, reply) => {
    const info = toErrorInfo(err);
    const status = err instanceof PlatformError ? err.status : (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) req.log?.error({ err }, 'request failed');
    // Unexpected errors (database, SDK, bugs) never reach clients verbatim: their text can reveal schema,
    // constraint names or whether another tenant's id exists.
    if (!(err instanceof PlatformError) && status >= 500) {
      return reply.status(status).send({ error: { code: 'INTERNAL', message: 'internal error' } });
    }
    const retryAfter = (info.details as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds;
    if (retryAfter) reply.header('retry-after', String(retryAfter));
    reply.status(status).send({ error: { code: err instanceof PlatformError ? info.code : status === 400 ? 'BAD_REQUEST' : info.code, message: info.message, details: info.details } });
  });

  const auth = (req: FastifyRequest): Promise<UserPrincipal> => p.auth.authenticate(req.headers.authorization, req.headers['x-tenant-id'] as string | undefined);
  const kick = <T>(v: T): T => {
    if (opts.runsWorker !== false) p.engine.kick();
    return v;
  };

  // ------------------------------------------------------------------------------------------ public
  // Liveness: process only. ECS and the ALB use it, so it must not depend on the database — otherwise a short
  // database blip marks every task unhealthy and ECS replaces the whole fleet at once.
  app.get('/healthz', async () => ({ ok: true }));
  // Readiness / diagnostics: database reachable. Not routed through CloudFront.
  app.get('/readyz', async () => {
    await p.db.system((q) => q.one('select 1'));
    return { ok: true, db: p.db.kind };
  });

  app.get('/api/meta', async () => {
    const o = p.config.oidc;
    return {
      authMode: p.config.authMode,
      modelProvider: p.config.modelProvider,
      models: p.modelCatalog,
      version: '0.1.0',
      // Public PKCE parameters only (no client secret: the SPA is a public client).
      oidc: p.config.authMode === 'oidc' && o?.authorizeUrl && o.tokenUrl && o.clientId ? { authorizeUrl: o.authorizeUrl, tokenUrl: o.tokenUrl, clientId: o.clientId, scopes: o.scopes } : undefined,
    };
  });

  app.post('/api/auth/dev-login', async (req) => {
    const b = parse(z.object({ email: z.string().email(), tenantId: z.string().optional() }), req.body);
    return p.auth.devLogin(b.email, b.tenantId);
  });

  app.get('/api/auth/dev-users', async () => {
    if (p.config.authMode !== 'dev') throw new PlatformError('FORBIDDEN', 'dev login is disabled');
    // System call site (dev only): lists demo identities for the login screen.
    const rows = await p.db.system((q) =>
      q.q(`select u.email, u.display_name, t.name as tenant_name, t.id as tenant_id, m.role from users u join memberships m on m.user_id = u.id join tenants t on t.id = m.tenant_id where m.status = 'active' order by t.name, m.role, u.email`),
    );
    return camelAll(rows);
  });

  app.post('/api/signup', async (req) => {
    const b = parse(
      z.object({ organizationName: z.string().min(2).max(120), slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/), email: z.string().email(), displayName: z.string().min(1).max(120), plan: z.enum(['standard', 'enterprise', 'regulated']).optional() }),
      req.body,
    );
    if (p.config.authMode !== 'dev') throw new PlatformError('FORBIDDEN', 'self-service signup is handled by the identity provider in this deployment');
    const r = await p.tenants.provision({ name: b.organizationName, slug: b.slug, plan: b.plan, owner: { email: b.email, displayName: b.displayName } });
    return { tenantId: r.tenant.id, token: await p.auth.issue(r.owner.id, r.tenant.id) };
  });

  app.post('/api/invitations/accept', async (req) => {
    const b = parse(z.object({ token: z.string().min(10), displayName: z.string().min(1).max(120) }), req.body);
    const r = await p.tenants.acceptInvitation(b.token, b.displayName);
    return { ...r, token: p.config.authMode === 'dev' ? await p.auth.issue(r.userId, r.tenantId) : undefined };
  });

  // Inbound webhooks and email (signed). Tenant is derived from the endpoint token, never from the payload.
  const ingest = async (req: FastifyRequest, kind: 'webhook' | 'email') => {
    const token = (req.params as { token: string }).token;
    // The signature covers the exact bytes received; only the JSON parser keeps them (req.rawBody). Any other
    // content type would be verified against an empty body, so it is refused before anything else.
    if (req.rawBody === undefined) throw new PlatformError('BAD_REQUEST', 'webhooks must be sent as application/json');
    const ep = await p.workflows.resolveEndpoint(token, kind);
    if (!ep) throw new PlatformError('NOT_FOUND', 'unknown endpoint');
    const ts = Number(req.headers['x-timestamp']);
    const sig = String(req.headers['x-signature'] ?? '');
    if (!Number.isFinite(ts) || Math.abs(p.clock.now().getTime() / 1000 - ts) > 300) throw new PlatformError('UNAUTHENTICATED', 'missing or stale x-timestamp');
    const { signingSecret } = await p.secrets.get(ep.tenant_id, ep.secret_ref);
    const expected = Buffer.from(signWebhook(signingSecret, ts, req.rawBody ?? ''));
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
      await p.audit.recordTx({ tenantId: ep.tenant_id, actorType: 'system', actorId: kind, action: 'endpoint.rejected', resourceType: 'workflow', resourceId: ep.workflow_id, outcome: 'denied', details: { reason: 'bad signature' } });
      throw new PlatformError('UNAUTHENTICATED', 'invalid signature');
    }
    // Replay protection inside the 5-minute window: a signature (timestamp + body) is accepted once.
    const fresh = await p.db.tenant(ep.tenant_id, (q) =>
      q.one('insert into webhook_deliveries (tenant_id, endpoint_kind, signature_hash, received_at) values ($1, $2, $3, $4) on conflict do nothing returning 1 as ok', [ep.tenant_id, kind, sha256(sig), p.clock.now()]),
    );
    if (!fresh) throw new PlatformError('CONFLICT', 'duplicate delivery');
    await p.db.tenant(ep.tenant_id, (q) => q.q('delete from webhook_deliveries where received_at < $1', [new Date(p.clock.now().getTime() - 3_600_000)]));
    const r = await p.engine.startRun({
      tenantId: ep.tenant_id,
      workflowId: ep.workflow_id,
      triggerType: kind,
      payload: req.body,
      correlationId: (req.headers['x-request-id'] as string | undefined) ?? undefined,
    });
    return kick({ accepted: true, runId: r.runId });
  };
  app.post('/hooks/email/:token', async (req, reply) => reply.status(202).send(await ingest(req, 'email')));
  app.post('/hooks/:token', async (req, reply) => reply.status(202).send(await ingest(req, 'webhook')));

  // ------------------------------------------------------------------------------------------ identity
  app.get('/api/me', async (req) => {
    const P = await auth(req);
    const [orgs, current] = await Promise.all([p.tenants.organizationsFor(P.userId), p.tenants.current(P)]);
    const workspacePermissions = Object.fromEntries(Object.keys(P.workspaceRoles).map((ws) => [ws, [...permissionsFor(P, ws)]]));
    return { principal: P, permissions: [...permissionsFor(P)], workspacePermissions, organizations: orgs, ...current };
  });
  app.post('/api/auth/switch-tenant', async (req) => {
    const P = await auth(req);
    const b = parse(z.object({ tenantId: z.string() }), req.body);
    return p.auth.switchTenant(P, b.tenantId);
  });
  app.get('/api/members', async (req) => p.tenants.members(await auth(req)));
  app.post('/api/members/invite', async (req) => {
    const b = parse(z.object({ email: z.string().email(), role: z.string(), workspaceId: z.string().uuid().nullish() }), req.body);
    return p.tenants.invite(await auth(req), b);
  });
  app.patch('/api/members/:userId', async (req) => {
    const b = parse(z.object({ role: z.string().optional(), status: z.enum(['active', 'suspended']).optional(), attributes: z.record(z.string(), z.unknown()).optional() }), req.body);
    return p.tenants.updateMember(await auth(req), id(req, 'userId'), b);
  });
  app.post('/api/workspaces', async (req) => p.tenants.createWorkspace(await auth(req), parse(z.object({ name: z.string().min(2).max(80) }), req.body).name));
  app.post('/api/workspaces/:id/members', async (req) => {
    const b = parse(z.object({ userId: z.string().uuid(), role: z.string() }), req.body);
    return p.tenants.addWorkspaceRole(await auth(req), id(req), b.userId, b.role);
  });

  // ------------------------------------------------------------------------------------------ catalogs
  app.get('/api/catalog/nodes', async (req) => {
    await auth(req);
    return nodeCatalog();
  });
  app.get('/api/catalog/connectors', async (req) => {
    await auth(req);
    return p.tools.catalog();
  });

  // ------------------------------------------------------------------------------------------ agents
  app.get('/api/agents', async (req) => p.agents.list(await auth(req), (req.query as { workspaceId?: string }).workspaceId || undefined));
  app.post('/api/agents', async (req) => {
    const b = parse(z.object({ workspaceId: z.string().uuid(), spec: z.unknown() }), req.body);
    return p.agents.create(await auth(req), b);
  });
  app.post('/api/agents/draft', async (req) => {
    const b = parse(z.object({ workspaceId: z.string().uuid(), description: z.string().min(10).max(4_000) }), req.body);
    return p.agents.draftFromDescription(await auth(req), b);
  });
  app.get('/api/agents/:id', async (req) => p.agents.get(await auth(req), id(req)));
  app.put('/api/agents/:id', async (req) => p.agents.update(await auth(req), id(req), (req.body as { spec?: unknown })?.spec));
  app.post('/api/agents/:id/publish', async (req) => p.agents.publish(await auth(req), id(req), parse(z.object({ changelog: z.string().max(500).optional() }), req.body).changelog));
  app.post('/api/agents/:id/deprecate', async (req) => p.agents.deprecate(await auth(req), id(req)));
  app.post('/api/agents/:id/rollback', async (req) => p.agents.rollback(await auth(req), id(req), parse(z.object({ version: z.number().int().positive() }), req.body).version));
  app.post('/api/agents/:id/run', async (req) => {
    const b = parse(z.object({ input: z.unknown(), draft: z.boolean().optional(), version: z.number().int().positive().optional() }), req.body);
    return kick(await p.agents.runInteractive(await auth(req), id(req), b.input ?? '', b));
  });
  app.get('/api/agents/:id/runs', async (req) => p.agents.listRuns(await auth(req), id(req)));
  app.get('/api/agent-runs', async (req) => p.agents.listRuns(await auth(req)));
  app.get('/api/agent-runs/:id', async (req) => p.agents.getRun(await auth(req), id(req)));

  // ------------------------------------------------------------------------------------------ workflows
  app.get('/api/workflows', async (req) => p.workflows.list(await auth(req), (req.query as { workspaceId?: string }).workspaceId || undefined));
  app.post('/api/workflows', async (req) => {
    const b = parse(z.object({ workspaceId: z.string().uuid(), name: z.string().min(2).max(120), description: z.string().max(1000).optional(), definition: z.unknown().optional(), callableByAgents: z.boolean().optional() }), req.body);
    return p.workflows.create(await auth(req), b);
  });
  app.get('/api/workflows/:id', async (req) => p.workflows.get(await auth(req), id(req)));
  app.put('/api/workflows/:id', async (req) => {
    const b = parse(z.object({ name: z.string().min(2).max(120).optional(), description: z.string().max(1000).optional(), definition: z.unknown().optional(), callableByAgents: z.boolean().optional() }), req.body);
    return p.workflows.update(await auth(req), id(req), b);
  });
  app.post('/api/workflows/:id/validate', async (req) => p.workflows.validate(await auth(req), id(req), (req.body as { definition?: unknown })?.definition));
  app.post('/api/workflows/:id/publish', async (req) => p.workflows.publish(await auth(req), id(req), parse(z.object({ changelog: z.string().max(500).optional() }), req.body).changelog));
  app.post('/api/workflows/:id/rollback', async (req) => p.workflows.rollback(await auth(req), id(req), parse(z.object({ version: z.number().int().positive() }), req.body).version));
  app.get('/api/workflows/:id/versions/:version', async (req) => p.workflows.getVersion(await auth(req), id(req), Number((req.params as { version: string }).version)));
  app.post('/api/workflows/:id/nodes/:nodeId/test', async (req) => {
    const b = parse(z.object({ trigger: z.unknown().optional(), nodes: z.record(z.string(), z.unknown()).optional() }), req.body ?? {});
    return p.engine.testNode(await auth(req), id(req), (req.params as { nodeId: string }).nodeId, b);
  });
  app.post('/api/workflows/:id/test', async (req) => p.workflows.run(await auth(req), id(req), (req.body as { payload?: unknown })?.payload, { draft: true }));
  app.post('/api/workflows/:id/run', async (req) => p.workflows.run(await auth(req), id(req), (req.body as { payload?: unknown })?.payload));
  app.post('/api/workflows/:id/endpoints/:kind/rotate', async (req) => {
    const kind = (req.params as { kind: string }).kind;
    if (kind !== 'webhook' && kind !== 'email') throw new PlatformError('NOT_FOUND', 'unknown endpoint kind');
    return p.workflows.rotateEndpoint(await auth(req), id(req), kind);
  });

  // ------------------------------------------------------------------------------------------ runs + approvals
  app.get('/api/runs', async (req) => {
    const qs = req.query as { workflowId?: string; status?: string; limit?: string };
    return p.engine.listRuns(await auth(req), { workflowId: isUuid(qs.workflowId) ? qs.workflowId : undefined, status: qs.status || undefined, limit: qs.limit ? Number(qs.limit) : undefined });
  });
  app.get('/api/runs/:id', async (req) => p.engine.getRun(await auth(req), id(req)));
  app.post('/api/runs/:id/cancel', async (req) => p.engine.cancel(await auth(req), id(req)));
  app.post('/api/runs/:id/rerun', async (req) => {
    const P = await auth(req);
    const run = await p.engine.getRun(P, id(req));
    assertCan(P, 'workflow:run', run.workspaceId as string);
    return kick(await p.engine.startRun({ tenantId: P.tenantId, workflowId: run.workflowId as string, version: (run.version as number) || undefined, draft: !run.version, isTest: Boolean(run.isTest), triggerType: 'rerun', payload: run.triggerPayload, startedBy: P.userId }));
  });
  app.get('/api/approvals', async (req) => p.approvals.list(await auth(req), (req.query as { status?: string }).status || undefined));
  app.get('/api/approvals/:id', async (req) => p.approvals.get(await auth(req), id(req)));
  app.post('/api/approvals/:id/decision', async (req) => {
    const b = parse(z.object({ decision: z.enum(['approved', 'rejected']), reason: z.string().max(1000).optional() }), req.body);
    return kick(await p.approvals.decide(await auth(req), id(req), b.decision, b.reason));
  });

  // ------------------------------------------------------------------------------------------ integrations
  app.get('/api/connections', async (req) => {
    const P = await auth(req);
    assertCan(P, 'connection:read');
    return p.tools.listConnections(P.tenantId);
  });
  app.post('/api/connections', async (req) => {
    const P = await auth(req);
    assertCan(P, 'connection:manage');
    const b = parse(
      z.object({ connectorId: z.string(), name: z.string().regex(/^[a-z0-9_-]{2,40}$/), credential: z.record(z.string(), z.string()).optional(), config: z.record(z.string(), z.unknown()).optional(), workspaceId: z.string().uuid().nullish() }),
      req.body,
    );
    const connector = CONNECTOR_MAP[b.connectorId];
    if (!connector) throw new PlatformError('VALIDATION_FAILED', `unknown connector ${b.connectorId}`);
    const missing = connector.auth.fields.filter((f) => !b.credential?.[f]);
    if (connector.auth.type !== 'none' && missing.length) throw new PlatformError('VALIDATION_FAILED', `missing credential fields: ${missing.join(', ')}`);
    const ref = b.credential ? await p.secrets.put(P.tenantId, 'connection', b.credential) : null;
    return p.db.tenant(P.tenantId, (q) => p.tools.createConnection(q, P.tenantId, P.userId, b, ref));
  });

  // ------------------------------------------------------------------------------------------ policies
  app.get('/api/policies', async (req) => {
    const P = await auth(req);
    assertCan(P, 'policy:read');
    return p.policies.list(P.tenantId);
  });
  app.post('/api/policies', async (req) => {
    const P = await auth(req);
    assertCan(P, 'policy:manage');
    const b = parse(
      z.object({ name: z.string().min(2).max(120), description: z.string().max(500).optional(), effect: z.enum(['allow', 'require_approval', 'deny']), cedar: z.string().max(5000).optional(), template: z
          .object({
            principalType: z.enum(['Any', 'User', 'Agent', 'WorkflowRun']),
            action: z.string().max(200),
            field: z.string().max(100).optional(),
            operator: z.enum(['>', '>=', '<', '<=', '==', '!=', 'has']).optional(),
            value: z.union([z.number(), z.string().max(500), z.boolean()]).optional(),
          })
          .strict()
          .optional() }),
      req.body,
    );
    return p.db.tenant(P.tenantId, (q) => p.policies.create(q, P.tenantId, P.userId, { ...b, effect: b.effect as PolicyEffect }));
  });
  app.patch('/api/policies/:id', async (req) => {
    const P = await auth(req);
    assertCan(P, 'policy:manage');
    const b = parse(z.object({ enabled: z.boolean() }), req.body);
    return p.policies.setEnabled(P.tenantId, P.userId, id(req), b.enabled);
  });
  app.post('/api/policies/simulate', async (req) => {
    const P = await auth(req);
    assertCan(P, 'policy:read');
    const b = parse(z.object({ principalType: z.enum(['User', 'Agent', 'WorkflowRun']), principalId: z.string().optional(), toolRef: z.string(), input: z.record(z.string(), z.unknown()).default({}) }), req.body);
    const tool = await p.tools.resolve(P.tenantId, b.toolRef);
    if (!tool) throw new PlatformError('NOT_FOUND', `unknown tool ${b.toolRef}`);
    return p.policies.decide({
      tenantId: P.tenantId,
      principal: { type: b.principalType, id: b.principalId ?? 'simulation', attrs: { tenantId: P.tenantId } },
      action: { id: `${tool.connector.id}.${tool.action.id}`, groups: [tool.connector.id, `risk:${tool.action.risk}`] },
      resource: { type: 'Connection', id: tool.connection.id, attrs: { tenantId: P.tenantId, connector: tool.connector.id, name: tool.connection.name } },
      context: { input: b.input, risk: tool.action.risk },
    });
  });

  // ------------------------------------------------------------------------------------------ governance controls (ADR-0036 … 0040)
  app.get('/api/governance', async (req) => {
    const P = await auth(req);
    assertCan(P, 'policy:read');
    const [settings, egressRules] = await Promise.all([p.controls.settings(P.tenantId), p.controls.listEgress(P.tenantId)]);
    return { settings, egressRules };
  });
  app.patch('/api/governance/settings', async (req) => {
    const b = parse(
      z.object({ egressMode: z.enum(['enforce', 'monitor']).optional(), capabilityPolicy: z.enum(['off', 'warn', 'enforce']).optional(), maxRunCostUsd: z.number().positive().max(100_000).nullable().optional() }),
      req.body,
    );
    return p.controls.updateSettings(await auth(req), b);
  });
  app.post('/api/governance/egress', async (req) => {
    const b = parse(z.object({ channel: z.enum(['email', 'chat', 'http']), pattern: z.string().min(1).max(200), note: z.string().max(300).optional() }), req.body);
    return p.controls.addEgress(await auth(req), b);
  });
  app.delete('/api/governance/egress/:id', async (req) => p.controls.removeEgress(await auth(req), id(req)));
  app.get('/api/governance/review', async (req) => p.controls.review(await auth(req)));
  app.get('/api/agents/:id/capabilities', async (req) => p.controls.agentCapabilities(await auth(req), id(req)));
  app.patch('/api/workspaces/:id/budget', async (req) => {
    const b = parse(z.object({ monthlyModelBudgetUsd: z.number().min(0).max(1_000_000).nullable() }), req.body);
    return p.controls.setWorkspaceBudget(await auth(req), id(req), b.monthlyModelBudgetUsd);
  });

  // ------------------------------------------------------------------------------------------ knowledge, documents, governance
  app.get('/api/knowledge', async (req) => p.context.list(await auth(req)));
  app.post('/api/knowledge', async (req) => {
    const b = parse(z.object({ title: z.string().min(2).max(200), body: z.string().min(1).max(50_000), tags: z.array(z.string()).optional(), workspaceId: z.string().uuid().nullish() }), req.body);
    return p.context.create(await auth(req), b);
  });
  app.get('/api/documents', async (req) => {
    const P = await auth(req);
    assertCan(P, 'document:read');
    return p.db.tenant(P.tenantId, async (q) => camelAll(await q.q('select id, workspace_id, run_id, filename, content_type, sha256, size_bytes, created_at from documents order by created_at desc limit 200')));
  });
  app.get('/api/documents/:id/content', async (req, reply) => {
    const P = await auth(req);
    assertCan(P, 'document:read');
    const doc = await p.db.tenant(P.tenantId, (q) => q.one('select storage_key, content_type, filename from documents where id = $1', [id(req)]));
    if (!doc) throw new PlatformError('NOT_FOUND', 'document not found');
    const body = await p.storage.get(P.tenantId, doc.storage_key);
    // Stored content types can come from workflow templates: serve only an allow-list, always as a download,
    // so a document can never execute as HTML/JS in the app's origin.
    const type = DOCUMENT_TYPES.has(String(doc.content_type)) ? doc.content_type : 'application/octet-stream';
    const filename = String(doc.filename).replace(/[^\w.\- ]/g, '_');
    return reply.header('content-type', type).header('x-content-type-options', 'nosniff').header('content-disposition', `attachment; filename="${filename}"`).send(body);
  });
  app.get('/api/usage', async (req) => {
    const P = await auth(req);
    assertCan(P, 'usage:read');
    return p.usage.summary(P.tenantId);
  });
  app.get('/api/audit', async (req) => {
    const P = await auth(req);
    assertCan(P, 'audit:read');
    return p.audit.list(P.tenantId, Math.min(Number((req.query as { limit?: string }).limit ?? 200), 1000));
  });

  // ------------------------------------------------------------------------------------------ dev-only tools
  if (p.config.authMode === 'dev') {
    /** Fault injection for demonstrating failure boundaries from the UI. Owner/admin only, dev mode only. */
    app.post('/api/dev/faults', async (req) => {
      const P = await auth(req);
      assertCan(P, 'tenant:manage');
      const b = parse(z.object({ policyStoreDown: z.boolean().optional(), contextDown: z.boolean().optional(), secretStoreDown: z.boolean().optional(), modelsDown: z.boolean().optional(), connectorFault: z.object({ connector: z.string(), action: z.string(), count: z.number().int().min(0).max(20) }).optional() }), req.body);
      if (b.policyStoreDown !== undefined) p.faults.policyStoreDown = b.policyStoreDown;
      if (b.contextDown !== undefined) p.faults.contextDown = b.contextDown;
      if (b.secretStoreDown !== undefined) p.faults.secretStoreDown = b.secretStoreDown;
      if (b.modelsDown !== undefined && p.demoModel) b.modelsDown ? p.demoModel.failing.add('*') : p.demoModel.failing.delete('*');
      if (b.connectorFault) p.sandbox.injectFault(b.connectorFault.connector, b.connectorFault.action, b.connectorFault.count);
      return { faults: p.faults, modelsDown: p.demoModel?.failing.has('*') ?? false, breakers: p.models.breakerStatus() };
    });
    /** Demo payloads for the UI's "run with sample" buttons. */
    app.get('/api/dev/samples', async (req) => {
      await auth(req);
      const f = await import('../seed/fixtures');
      return {
        manifests: [
          { label: 'Weight discrepancy (HF-SEA-10023)', payload: { filename: 'MNF-2026-118842.txt', text: f.MANIFEST_DISCREPANCY } },
          { label: 'Clean manifest (HF-SEA-10024)', payload: { filename: 'MNF-2026-118901.txt', text: f.MANIFEST_CLEAN } },
          { label: 'Invalid container number (HF-SEA-10027)', payload: { filename: 'MNF-2026-118955.txt', text: f.MANIFEST_BAD_CONTAINER } },
          { label: 'Prompt injection in cargo description (HF-SEA-10031)', payload: { filename: 'MNF-2026-119002.txt', text: f.MANIFEST_INJECTION } },
        ],
        emails: [
          { label: 'Refund request EUR 240 (approval)', payload: f.EMAIL_REFUND },
          { label: 'Refund EUR 7,500 (denied by policy)', payload: f.EMAIL_LARGE_REFUND },
          { label: 'Spam', payload: f.EMAIL_SPAM },
        ],
      };
    });
    /** Read-only view of the simulated SaaS systems behind this tenant's own connections. */
    app.get('/api/dev/sandbox', async (req) => {
      const P = await auth(req);
      assertCan(P, 'connection:read');
      const conns = await p.db.tenant(P.tenantId, (q) => q.q('select name, connector_id, secret_ref from connections'));
      const out: Record<string, unknown> = {};
      for (const c of conns) {
        if (!c.secret_ref) continue;
        const cred = await p.secrets.get(P.tenantId, c.secret_ref);
        const acct = p.sandbox.accountForKey(cred.apiKey ?? cred.accessToken);
        if (acct) out[c.name] = p.sandbox.snapshot(acct);
      }
      return out;
    });
  }

  // ------------------------------------------------------------------------------------------ static web app (single-container deployments)
  const webDist = opts.webDist;
  if (webDist && existsSync(path.join(webDist, 'index.html'))) {
    const types: Record<string, string> = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
    app.setNotFoundHandler((req: FastifyRequest, reply: FastifyReply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/hooks/')) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'route not found' } });
      const clean = path.normalize(decodeURIComponent(req.url.split('?')[0])).replace(/^(\.\.[/\\])+/, '');
      const file = path.join(webDist, clean);
      const target = file.startsWith(webDist) && existsSync(file) && !file.endsWith(path.sep) && path.extname(file) ? file : path.join(webDist, 'index.html');
      return reply.header('content-type', types[path.extname(target)] ?? 'application/octet-stream').send(readFileSync(target));
    });
  }

  return app;
}
