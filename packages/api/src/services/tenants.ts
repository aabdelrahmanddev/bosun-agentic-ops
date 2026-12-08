import { randomBytes } from 'node:crypto';
import {
  PLAN_DEFAULTS,
  PlatformError,
  assertCan,
  canGrantRole,
  isRole,
  sha256,
  type Role,
  type UserPrincipal,
} from '@platform/core';
import { camelAll, j, type Q } from '../db';
import type { Platform } from '../platform';

export interface ProvisionInput {
  name: string;
  slug: string;
  plan?: 'standard' | 'enterprise' | 'regulated';
  isolationTier?: 'pool' | 'bridge' | 'silo';
  dataRegion?: string;
  owner: { email: string; displayName: string };
}

/** Baseline tenant policies created at onboarding (editable by tenant admins). */
export const DEFAULT_TENANT_POLICIES = [
  {
    name: 'Read actions are allowed',
    description: 'Any principal may perform read-only connector actions on its own tenant\'s connections.',
    effect: 'allow' as const,
    cedar: 'permit(principal, action in Action::"risk:read", resource);',
  },
  {
    name: 'Workflows may perform write actions',
    description: 'Published workflows (deterministic, reviewed) may perform write actions. Agents need an explicit rule.',
    effect: 'allow' as const,
    cedar: 'permit(principal is WorkflowRun, action in Action::"risk:write", resource);',
  },
];

/**
 * Tenant lifecycle and identity: provisioning, membership, invitations, workspaces.
 * The tenant id in a token is only a selector: every request re-loads the membership (status + role).
 */
export class TenantService {
  constructor(private readonly p: Platform) {}

  /** Onboarding. System transaction (documented call site): the tenant does not exist yet, so there is no tenant context. */
  async provision(input: ProvisionInput) {
    const plan = input.plan ?? 'standard';
    const limits = PLAN_DEFAULTS[plan];
    const email = input.owner.email.trim().toLowerCase();
    return this.p.db.system(async (q) => {
      const exists = await q.one('select 1 from tenants where slug = $1', [input.slug]);
      if (exists) throw new PlatformError('CONFLICT', `organization slug "${input.slug}" is taken`);
      const tenant = await q.one(
        `insert into tenants (name, slug, plan, isolation_tier, status, data_region) values ($1, $2, $3, $4, 'active', $5) returning *`,
        [input.name, input.slug, plan, input.isolationTier ?? (plan === 'regulated' ? 'silo' : 'pool'), input.dataRegion ?? 'eu-central-1'],
      );
      await q.q(
        `insert into tenant_limits (tenant_id, max_concurrent_runs, max_runs_per_minute, monthly_model_budget_usd, max_agent_iterations, max_workflow_nodes, disabled_node_types)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [tenant!.id, limits.maxConcurrentRuns, limits.maxRunsPerMinute, limits.monthlyModelBudgetUsd, limits.maxAgentIterations, limits.maxWorkflowNodes, limits.disabledNodeTypes],
      );
      const user = await this.upsertUser(q, email, input.owner.displayName);
      await q.q(`insert into memberships (tenant_id, user_id, role) values ($1, $2, 'org_owner')`, [tenant!.id, user.id]);
      const ws = await q.one(`insert into workspaces (tenant_id, name, slug) values ($1, 'General', 'general') returning *`, [tenant!.id]);
      for (const pol of DEFAULT_TENANT_POLICIES) {
        await q.q('insert into policy_rules (tenant_id, name, description, effect, cedar) values ($1, $2, $3, $4, $5)', [tenant!.id, pol.name, pol.description, pol.effect, pol.cedar]);
      }
      await this.p.audit.record(q, { tenantId: tenant!.id, actorType: 'user', actorId: user.id, action: 'tenant.provisioned', resourceType: 'tenant', resourceId: tenant!.id, details: { plan, slug: input.slug } });
      return { tenant: tenant!, owner: user, workspace: ws! };
    });
  }

  private async upsertUser(q: Q, email: string, displayName: string) {
    const row = await q.one(
      `insert into users (email, display_name) values ($1, $2) on conflict (email) do update set display_name = users.display_name returning *`,
      [email, displayName],
    );
    return row!;
  }

  /** Builds the authorisation principal for (user, tenant). Throws if the membership is missing or suspended. */
  async loadPrincipal(userId: string, tenantId: string): Promise<UserPrincipal> {
    return this.p.db.tenant(tenantId, async (q) => {
      const m = await q.one(
        `select m.role, m.status, m.attributes, u.email, u.display_name, t.status as tenant_status
           from memberships m join users u on u.id = m.user_id join tenants t on t.id = m.tenant_id
          where m.user_id = $1`,
        [userId],
      );
      if (!m || m.status !== 'active') throw new PlatformError('FORBIDDEN', 'not a member of this organization');
      if (m.tenant_status !== 'active') throw new PlatformError('FORBIDDEN', `organization is ${m.tenant_status}`);
      const ws = await q.q<{ workspace_id: string; role: Role }>('select workspace_id, role from workspace_members where user_id = $1', [userId]);
      const workspaceRoles: Record<string, Role[]> = {};
      for (const r of ws) (workspaceRoles[r.workspace_id] ??= []).push(r.role);
      return {
        kind: 'user',
        userId,
        tenantId,
        email: m.email,
        displayName: m.display_name,
        orgRole: m.role,
        workspaceRoles,
        attributes: m.attributes ?? {},
      };
    });
  }

  /** Login lookup (system call site): which organizations does this identity belong to? */
  async organizationsFor(userId: string) {
    return this.p.db.system(async (q) =>
      camelAll(
        await q.q(
          `select t.id, t.name, t.slug, t.plan, m.role from memberships m join tenants t on t.id = m.tenant_id
            where m.user_id = $1 and m.status = 'active' and t.status = 'active' order by t.name`,
          [userId],
        ),
      ),
    );
  }

  async userByEmail(email: string) {
    return this.p.db.system((q) => q.one('select id, email, display_name from users where email = $1', [email.trim().toLowerCase()]));
  }

  async current(principal: UserPrincipal) {
    return this.p.db.tenant(principal.tenantId, async (q) => {
      const t = await q.one('select id, name, slug, plan, isolation_tier, data_region, cell, status, created_at from tenants');
      const workspaces = await q.q('select id, name, slug from workspaces order by created_at');
      return { tenant: t && camelAll([t])[0], workspaces: camelAll(workspaces) };
    });
  }

  async createWorkspace(principal: UserPrincipal, name: string) {
    assertCan(principal, 'workspace:manage');
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'workspace';
    return this.p.db.tenant(principal.tenantId, async (q) => {
      const row = await q.one('insert into workspaces (tenant_id, name, slug) values ($1, $2, $3) returning id, name, slug', [principal.tenantId, name, slug]);
      await this.p.audit.record(q, { tenantId: principal.tenantId, actorType: 'user', actorId: principal.userId, action: 'workspace.created', resourceType: 'workspace', resourceId: row!.id });
      return row;
    });
  }

  async members(principal: UserPrincipal) {
    assertCan(principal, 'member:read');
    return this.p.db.tenant(principal.tenantId, async (q) => {
      const rows = await q.q(
        `select u.id as user_id, u.email, u.display_name, m.role, m.status, m.attributes,
                coalesce((select json_agg(json_build_object('workspaceId', wm.workspace_id, 'role', wm.role)) from workspace_members wm where wm.user_id = u.id), '[]') as workspace_roles
           from memberships m join users u on u.id = m.user_id order by u.email`,
      );
      const invitations = await q.q('select id, email, role, workspace_id, expires_at, accepted_at, created_at from invitations where accepted_at is null order by created_at desc');
      return { members: camelAll(rows), invitations: camelAll(invitations) };
    });
  }

  async invite(principal: UserPrincipal, input: { email: string; role: string; workspaceId?: string | null }) {
    assertCan(principal, 'member:invite');
    if (!isRole(input.role)) throw new PlatformError('VALIDATION_FAILED', `unknown role ${input.role}`);
    if (!canGrantRole(principal, input.role)) throw new PlatformError('FORBIDDEN', `you cannot grant the role ${input.role}`);
    const token = randomBytes(24).toString('base64url');
    const email = input.email.trim().toLowerCase();
    return this.p.db.tenant(principal.tenantId, async (q) => {
      if (input.workspaceId) {
        const ws = await q.one('select 1 from workspaces where id = $1', [input.workspaceId]);
        if (!ws) throw new PlatformError('NOT_FOUND', 'workspace not found');
      }
      const row = await q.one(
        `insert into invitations (tenant_id, email, role, workspace_id, token_hash, invited_by, expires_at) values ($1, $2, $3, $4, $5, $6, $7) returning id, email, role, expires_at`,
        [principal.tenantId, email, input.role, input.workspaceId ?? null, sha256(token), principal.userId, new Date(this.p.clock.now().getTime() + 7 * 86_400_000)],
      );
      await this.p.audit.record(q, { tenantId: principal.tenantId, actorType: 'user', actorId: principal.userId, action: 'member.invited', resourceType: 'invitation', resourceId: row!.id, details: { email, role: input.role } });
      // The token is returned once (the email adapter would deliver it); only its hash is stored.
      return { ...camelAll([row!])[0], token, acceptUrl: `${this.p.config.publicBaseUrl}/accept-invite?token=${token}` };
    });
  }

  /** Invitation acceptance (system call site: token lookup happens before tenant context exists). */
  async acceptInvitation(token: string, displayName: string) {
    const inv = await this.p.db.system((q) => q.one('select * from invitations where token_hash = $1', [sha256(token)]));
    if (!inv || inv.accepted_at) throw new PlatformError('NOT_FOUND', 'invitation not found or already used');
    if (new Date(inv.expires_at) < this.p.clock.now()) throw new PlatformError('CONFLICT', 'invitation expired');
    const tenant = await this.p.db.system((q) => q.one<{ status: string }>('select status from tenants where id = $1', [inv.tenant_id]));
    if (tenant?.status !== 'active') throw new PlatformError('NOT_FOUND', 'invitation not found or already used');
    const user = await this.p.db.system((q) => this.upsertUser(q, inv.email, displayName));
    await this.p.db.tenant(inv.tenant_id, async (q) => {
      const isWorkspaceRole = Boolean(inv.workspace_id);
      await q.q(`insert into memberships (tenant_id, user_id, role) values ($1, $2, $3) on conflict (tenant_id, user_id) do nothing`, [
        inv.tenant_id,
        user.id,
        isWorkspaceRole ? 'viewer' : inv.role,
      ]);
      if (isWorkspaceRole) {
        await q.q('insert into workspace_members (tenant_id, workspace_id, user_id, role) values ($1, $2, $3, $4) on conflict do nothing', [inv.tenant_id, inv.workspace_id, user.id, inv.role]);
      }
      await q.q('update invitations set accepted_at = $2 where id = $1', [inv.id, this.p.clock.now()]);
      await this.p.audit.record(q, { tenantId: inv.tenant_id, actorType: 'user', actorId: user.id, action: 'member.joined', resourceType: 'membership', resourceId: user.id, details: { role: inv.role, workspaceId: inv.workspace_id } });
    });
    return { userId: user.id as string, tenantId: inv.tenant_id as string };
  }

  async updateMember(principal: UserPrincipal, userId: string, input: { role?: string; status?: 'active' | 'suspended'; attributes?: Record<string, unknown> }) {
    assertCan(principal, 'member:manage');
    if (input.role !== undefined) {
      if (!isRole(input.role)) throw new PlatformError('VALIDATION_FAILED', `unknown role ${input.role}`);
      if (!canGrantRole(principal, input.role)) throw new PlatformError('FORBIDDEN', `you cannot grant the role ${input.role}`);
    }
    if (userId === principal.userId && (input.status !== undefined || input.role !== undefined || input.attributes !== undefined)) {
      // Self-service escalation guard: nobody changes their own role, status or attributes (e.g. approval limits).
      throw new PlatformError('FORBIDDEN', 'you cannot change your own membership');
    }
    return this.p.db.tenant(principal.tenantId, async (q) => {
      const target = await q.one<{ role: string; status: string }>('select role, status from memberships where user_id = $1', [userId]);
      if (!target) throw new PlatformError('NOT_FOUND', 'member not found');
      // The caller must be able to grant the role the target holds now, not just the new one:
      // an org_admin cannot demote, suspend or edit an org_owner.
      if (!isRole(target.role) || !canGrantRole(principal, target.role)) throw new PlatformError('FORBIDDEN', `you cannot change a member with the role ${target.role}`);
      const losesOwner = target.role === 'org_owner' && target.status === 'active' && ((input.role !== undefined && input.role !== 'org_owner') || input.status === 'suspended');
      if (losesOwner) {
        const owners = await q.one<{ n: number }>("select count(*)::int as n from memberships where role = 'org_owner' and status = 'active'");
        if ((owners?.n ?? 0) <= 1) throw new PlatformError('CONFLICT', 'an organization needs at least one active owner');
      }
      const row = await q.one(
        `update memberships set role = coalesce($2, role), status = coalesce($3, status), attributes = coalesce($4::jsonb, attributes) where user_id = $1 returning user_id, role, status, attributes`,
        [userId, input.role ?? null, input.status ?? null, input.attributes ? j(input.attributes) : null],
      );
      if (!row) throw new PlatformError('NOT_FOUND', 'member not found');
      await this.p.audit.record(q, { tenantId: principal.tenantId, actorType: 'user', actorId: principal.userId, action: 'member.updated', resourceType: 'membership', resourceId: userId, details: input });
      return camelAll([row])[0];
    });
  }

  async addWorkspaceRole(principal: UserPrincipal, workspaceId: string, userId: string, role: string) {
    assertCan(principal, 'member:manage');
    if (!isRole(role) || role.startsWith('org_')) throw new PlatformError('VALIDATION_FAILED', `invalid workspace role ${role}`);
    if (!canGrantRole(principal, role)) throw new PlatformError('FORBIDDEN', `you cannot grant the role ${role}`);
    return this.p.db.tenant(principal.tenantId, async (q) => {
      // Foreign keys are checked without RLS: verify both ids are visible in this tenant before inserting,
      // otherwise a row could reference another tenant's workspace (and FK errors would reveal which ids exist).
      const ws = await q.one('select id from workspaces where id = $1', [workspaceId]);
      const member = await q.one('select user_id from memberships where user_id = $1', [userId]);
      if (!ws || !member) throw new PlatformError('NOT_FOUND', 'workspace or member not found');
      await q.q('insert into workspace_members (tenant_id, workspace_id, user_id, role) values ($1, $2, $3, $4) on conflict do nothing', [principal.tenantId, workspaceId, userId, role]);
      await this.p.audit.record(q, { tenantId: principal.tenantId, actorType: 'user', actorId: principal.userId, action: 'member.workspace_role_added', resourceType: 'workspace', resourceId: workspaceId, details: { userId, role } });
      return { ok: true };
    });
  }
}
