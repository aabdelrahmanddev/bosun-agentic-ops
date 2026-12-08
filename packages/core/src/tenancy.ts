import { PlatformError } from './errors';

/**
 * Tenant hierarchy used by the platform:
 *   Platform → Tenant (= customer organisation, the isolation and billing unit)
 *            → Workspaces (team/department scope for agents, workflows, knowledge)
 *            → Users (global identities) bound by Memberships (tenant role) and Workspace role bindings.
 * "Organization" and "Tenant" are deliberately the same thing: one fewer level to reason about.
 */
export const ROLES = [
  'org_owner',
  'org_admin',
  'workspace_admin',
  'agent_builder',
  'workflow_builder',
  'operator',
  'approver',
  'viewer',
] as const;
export type Role = (typeof ROLES)[number];
export const isRole = (r: unknown): r is Role => typeof r === 'string' && (ROLES as readonly string[]).includes(r);

export const PERMISSIONS = [
  'tenant:manage',
  'member:read',
  'member:invite',
  'member:manage',
  'workspace:manage',
  'agent:read',
  'agent:write',
  'agent:publish',
  'agent:run',
  'workflow:read',
  'workflow:write',
  'workflow:publish',
  'workflow:run',
  'run:read',
  'run:cancel',
  'approval:read',
  'approval:decide',
  'connection:read',
  'connection:manage',
  'policy:read',
  'policy:manage',
  'knowledge:read',
  'knowledge:write',
  'document:read',
  'document:write',
  'audit:read',
  'usage:read',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const READ: Permission[] = [
  'member:read',
  'agent:read',
  'workflow:read',
  'run:read',
  'connection:read',
  'policy:read',
  'knowledge:read',
  'document:read',
  'approval:read',
];

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  org_owner: PERMISSIONS,
  org_admin: PERMISSIONS.filter((p) => p !== 'tenant:manage'),
  workspace_admin: [
    ...READ,
    'agent:write',
    'agent:publish',
    'agent:run',
    'workflow:write',
    'workflow:publish',
    'workflow:run',
    'run:cancel',
    'connection:manage',
    'knowledge:write',
    'document:write',
    'member:invite',
    'usage:read',
    'audit:read',
  ],
  agent_builder: [...READ, 'agent:write', 'agent:publish', 'agent:run', 'knowledge:write'],
  workflow_builder: [...READ, 'workflow:write', 'workflow:publish', 'workflow:run', 'run:cancel', 'agent:run', 'document:write'],
  operator: [...READ, 'workflow:run', 'agent:run', 'run:cancel', 'document:write'],
  approver: [...READ, 'approval:decide'],
  viewer: READ,
};

export interface UserPrincipal {
  kind: 'user';
  userId: string;
  tenantId: string;
  email: string;
  displayName: string;
  orgRole: Role;
  /** workspaceId → roles granted in that workspace only */
  workspaceRoles: Record<string, Role[]>;
  /** ABAC attributes, e.g. approvalLimitCents, department */
  attributes: Record<string, unknown>;
}

export function permissionsFor(p: UserPrincipal, workspaceId?: string | null): Set<Permission> {
  const set = new Set<Permission>(ROLE_PERMISSIONS[p.orgRole] ?? []);
  if (workspaceId) for (const r of p.workspaceRoles[workspaceId] ?? []) for (const perm of ROLE_PERMISSIONS[r] ?? []) set.add(perm);
  return set;
}

export function can(p: UserPrincipal, perm: Permission, workspaceId?: string | null): boolean {
  return permissionsFor(p, workspaceId).has(perm);
}

export function assertCan(p: UserPrincipal, perm: Permission, workspaceId?: string | null): void {
  if (!can(p, perm, workspaceId)) {
    throw new PlatformError('FORBIDDEN', `Missing permission ${perm}${workspaceId ? ` in workspace ${workspaceId}` : ''}`);
  }
}

/** Roles a principal may grant: you cannot grant more than you hold (prevents privilege escalation via invitations). */
export function canGrantRole(p: UserPrincipal, role: Role): boolean {
  if (p.orgRole === 'org_owner') return true;
  if (role === 'org_owner') return false;
  const mine = new Set(ROLE_PERMISSIONS[p.orgRole]);
  return ROLE_PERMISSIONS[role].every((perm) => mine.has(perm));
}

export interface PlanLimits {
  maxConcurrentRuns: number;
  maxRunsPerMinute: number;
  monthlyModelBudgetUsd: number;
  maxAgentIterations: number;
  maxWorkflowNodes: number;
  disabledNodeTypes: string[];
}

export const PLAN_DEFAULTS: Record<'standard' | 'enterprise' | 'regulated', PlanLimits> = {
  standard: { maxConcurrentRuns: 20, maxRunsPerMinute: 60, monthlyModelBudgetUsd: 50, maxAgentIterations: 8, maxWorkflowNodes: 60, disabledNodeTypes: [] },
  enterprise: { maxConcurrentRuns: 200, maxRunsPerMinute: 600, monthlyModelBudgetUsd: 2000, maxAgentIterations: 12, maxWorkflowNodes: 200, disabledNodeTypes: [] },
  regulated: { maxConcurrentRuns: 200, maxRunsPerMinute: 600, monthlyModelBudgetUsd: 2000, maxAgentIterations: 12, maxWorkflowNodes: 200, disabledNodeTypes: ['integration.http'] },
};
