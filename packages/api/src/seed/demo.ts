import type { Role, UserPrincipal } from '@platform/core';
import type { Shipment } from '../connectors/sandbox';
import { j } from '../db';
import type { Platform } from '../platform';
import {
  HANSE_KNOWLEDGE,
  HANSE_SHIPMENTS,
  INVESTIGATOR_SPEC,
  NORTHWIND_CUSTOMERS,
  NORTHWIND_KNOWLEDGE,
  NOTIFY_WORKFLOW,
  TRIAGE_SPEC,
  emailWorkflow,
  manifestWorkflow,
} from './fixtures';

interface UserDef {
  key: string;
  email: string;
  name: string;
  role: Role;
  attributes?: Record<string, unknown>;
  workspaceRoles?: Array<{ workspace: string; role: Role }>;
}

interface ConnectionDef {
  name: string;
  connectorId: string;
  config?: Record<string, unknown>;
}

export interface SeededTenant {
  tenantId: string;
  slug: string;
  users: Record<string, string>;
  workspaces: Record<string, string>;
  accounts: Record<string, string>;
  agents: Record<string, string>;
  workflows: Record<string, string>;
  endpoints: Record<string, { url: string; token: string; signingSecret: string }>;
}

export interface DemoSeed {
  hanse: SeededTenant;
  northwind: SeededTenant;
}

/** Shared identity across tenants (a consultant): demonstrates global users + per-tenant memberships. */
const CONSULTANT = { email: 'mia@consulting.example', name: 'Mia Consultant' };

async function ensureTenant(
  p: Platform,
  def: { name: string; slug: string; plan: 'standard' | 'enterprise' | 'regulated'; owner: UserDef; users: UserDef[]; workspaces: Array<{ key: string; name: string }>; connections: ConnectionDef[] },
) {
  const existing = await p.db.system((q) => q.one('select id from tenants where slug = $1', [def.slug]));
  let tenantId: string = existing?.id;
  const fresh = !existing;
  if (fresh) {
    const r = await p.tenants.provision({ name: def.name, slug: def.slug, plan: def.plan, owner: { email: def.owner.email, displayName: def.owner.name } });
    tenantId = r.tenant.id;
  }
  const workspaces: Record<string, string> = {};
  const users: Record<string, string> = {};
  // Seeding is a privileged platform operation (system call site, like provisioning).
  await p.db.system(async (q) => {
    workspaces.general = (await q.one(`select id from workspaces where tenant_id = $1 and slug = 'general'`, [tenantId]))!.id;
    for (const ws of def.workspaces) {
      const slug = ws.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const row = await q.one(
        `insert into workspaces (tenant_id, name, slug) values ($1, $2, $3) on conflict (tenant_id, slug) do update set name = excluded.name returning id`,
        [tenantId, ws.name, slug],
      );
      workspaces[ws.key] = row!.id;
    }
    for (const u of [def.owner, ...def.users]) {
      const user = await q.one(
        `insert into users (email, display_name) values ($1, $2) on conflict (email) do update set display_name = excluded.display_name returning id`,
        [u.email, u.name],
      );
      users[u.key] = user!.id;
      await q.q(
        `insert into memberships (tenant_id, user_id, role, attributes) values ($1, $2, $3, $4::jsonb)
         on conflict (tenant_id, user_id) do update set role = excluded.role, attributes = excluded.attributes, status = 'active'`,
        [tenantId, user!.id, u.role, j(u.attributes ?? {})],
      );
      for (const wr of u.workspaceRoles ?? []) {
        await q.q('insert into workspace_members (tenant_id, workspace_id, user_id, role) values ($1, $2, $3, $4) on conflict do nothing', [tenantId, workspaces[wr.workspace], user!.id, wr.role]);
      }
    }
  });

  // Sandbox SaaS accounts + connections. The credential goes straight into the secret store; on re-seed (fresh
  // in-memory sandbox) existing connections get a rotated credential.
  const accounts: Record<string, string> = {};
  for (const c of def.connections) {
    const acct = p.sandbox.createAccount(c.connectorId, `${def.slug}-${c.name}`);
    accounts[c.name] = acct.accountId;
    const credential: Record<string, string> = c.connectorId === 'slack' ? { accessToken: acct.apiKey } : { apiKey: acct.apiKey };
    const ref = await p.secrets.put(tenantId, 'connection', credential);
    await p.db.tenant(tenantId, async (q) => {
      const conn = await q.one('select id from connections where name = $1', [c.name]);
      if (conn) await q.q('update connections set secret_ref = $2 where id = $1', [conn.id, ref]);
      else await p.tools.createConnection(q, tenantId, users[def.owner.key], { connectorId: c.connectorId, name: c.name, config: c.config, workspaceId: null }, ref);
    });
  }
  const owner = await p.tenants.loadPrincipal(users[def.owner.key], tenantId);
  return { tenantId, fresh, users, workspaces, accounts, owner };
}

async function lookupIds(p: Platform, tenantId: string) {
  return p.db.tenant(tenantId, async (q) => ({
    agents: Object.fromEntries((await q.q('select id, name from agents')).map((r) => [r.name, r.id])),
    workflows: Object.fromEntries((await q.q('select id, name from workflows')).map((r) => [r.name, r.id])),
  }));
}

async function addKnowledge(p: Platform, owner: UserPrincipal, docs: Array<{ title: string; body: string; tags: string[] }>) {
  for (const d of docs) await p.context.create(owner, { ...d, source: d.title.split(' ')[0].toLowerCase() });
}

/** Egress rules and governance settings (ADR-0036): where run-time destinations may point. */
async function addGovernance(
  p: Platform,
  tenantId: string,
  userId: string,
  g: { egressMode: 'enforce' | 'monitor'; rules: Array<{ channel: 'email' | 'chat' | 'http'; pattern: string; note: string }> },
) {
  await p.db.tenant(tenantId, async (q) => {
    await q.q(
      `insert into governance_settings (tenant_id, egress_mode, updated_by) values ($1, $2, $3)
       on conflict (tenant_id) do update set egress_mode = excluded.egress_mode, updated_by = excluded.updated_by`,
      [tenantId, g.egressMode, userId],
    );
    for (const r of g.rules) await p.controls.addEgressQ(q, tenantId, userId, r);
  });
}

async function addPolicies(p: Platform, tenantId: string, userId: string, rules: Array<{ name: string; description: string; effect: 'allow' | 'deny' | 'require_approval'; cedar: string }>) {
  await p.db.tenant(tenantId, async (q) => {
    for (const r of rules) await p.policies.create(q, tenantId, userId, r);
  });
}

export async function seedHanse(p: Platform): Promise<SeededTenant> {
  const t = await ensureTenant(p, {
    name: 'Hanse Freight Forwarding GmbH',
    slug: 'hanse-freight',
    plan: 'enterprise',
    owner: { key: 'anna', email: 'anna@hanse.example', name: 'Anna Schmidt (Head of Ops)', role: 'org_owner' },
    users: [
      { key: 'ben', email: 'ben@hanse.example', name: 'Ben Ito (Automation Lead)', role: 'workflow_builder', workspaceRoles: [{ workspace: 'ocean', role: 'agent_builder' }] },
      { key: 'carla', email: 'carla@hanse.example', name: 'Carla Rossi (Ops Approver)', role: 'approver' },
      { key: 'dev', email: 'dev@hanse.example', name: 'Dev Patel (Operator)', role: 'operator' },
      { key: 'vic', email: 'vic@hanse.example', name: 'Vic Novak (Viewer)', role: 'viewer' },
      { key: 'mia', email: CONSULTANT.email, name: CONSULTANT.name, role: 'viewer' },
    ],
    workspaces: [
      { key: 'ocean', name: 'Ocean Import' },
      { key: 'air', name: 'Air Export' },
    ],
    connections: [
      { name: 'tms', connectorId: 'tms' },
      { name: 'email', connectorId: 'email' },
      { name: 'slack', connectorId: 'slack' },
    ],
  });
  const tms = p.sandbox.account(t.accounts.tms);
  for (const s of HANSE_SHIPMENTS) tms.shipments.set(s.shipmentRef, structuredClone(s) as Shipment);

  const endpoints: SeededTenant['endpoints'] = {};
  if (t.fresh) {
    await addKnowledge(p, t.owner, HANSE_KNOWLEDGE);
    await addPolicies(p, t.tenantId, t.users.anna, [
      {
        name: 'Agents may never cancel shipments',
        description: 'Cancellation is a commercial decision taken by people in the TMS, never by automation.',
        effect: 'deny',
        cedar: 'forbid(principal is Agent, action == Action::"tms.cancel_shipment", resource);',
      },
    ]);
    // Enforced egress: customer notifications go to the booked customers' domains, alerts to the ops channel.
    await addGovernance(p, t.tenantId, t.users.anna, {
      egressMode: 'enforce',
      rules: [
        ...['bergmann.example', 'nordlicht.example', 'kontor.example', 'valvetec.example'].map((d) => ({ channel: 'email' as const, pattern: d, note: 'Customer with active bookings' })),
        { channel: 'chat', pattern: '#ocean-import-ops', note: 'Ocean import operations channel' },
      ],
    });
    const agent = await p.agents.create(t.owner, { workspaceId: t.workspaces.ocean, spec: INVESTIGATOR_SPEC });
    await p.agents.publish(t.owner, agent.id, 'Initial version');
    const notify = await p.workflows.create(t.owner, { workspaceId: t.workspaces.ocean, name: 'Customer notification', description: 'Sends a customer email. Reused by other workflows and callable by agents.', definition: NOTIFY_WORKFLOW, callableByAgents: true });
    await p.workflows.publish(t.owner, notify.id, 'Initial version');
    const wf = await p.workflows.create(t.owner, {
      workspaceId: t.workspaces.ocean,
      name: 'Freight manifest processing',
      description: 'Carrier manifest → extraction → booking comparison → agent investigation → exception → approval → correction and customer notification.',
      definition: manifestWorkflow(agent.id, notify.id),
    });
    const pub = await p.workflows.publish(t.owner, wf.id, 'Initial version');
    if (pub.endpoint) endpoints.manifest = pub.endpoint;
  }
  const ids = await lookupIds(p, t.tenantId);
  if (!t.fresh) endpoints.manifest = await p.workflows.createEndpoint(t.tenantId, ids.workflows['Freight manifest processing'], 'webhook', null, true);
  return {
    tenantId: t.tenantId,
    slug: 'hanse-freight',
    users: t.users,
    workspaces: t.workspaces,
    accounts: t.accounts,
    agents: { investigator: ids.agents['Manifest Discrepancy Investigator'] },
    workflows: { manifest: ids.workflows['Freight manifest processing'], notify: ids.workflows['Customer notification'] },
    endpoints,
  };
}

export async function seedNorthwind(p: Platform): Promise<SeededTenant> {
  const t = await ensureTenant(p, {
    name: 'Northwind Retail',
    slug: 'northwind',
    plan: 'standard',
    owner: { key: 'olivia', email: 'olivia@northwind.example', name: 'Olivia Hart (Owner)', role: 'org_owner' },
    users: [
      { key: 'sam', email: 'sam@northwind.example', name: 'Sam Lee (Builder)', role: 'workflow_builder', workspaceRoles: [{ workspace: 'support', role: 'agent_builder' }] },
      { key: 'rita', email: 'rita@northwind.example', name: 'Rita Gomez (Team Lead)', role: 'approver', attributes: { approvalLimitCents: 50_000 } },
      { key: 'frank', email: 'frank@northwind.example', name: 'Frank Weber (Finance Manager)', role: 'approver', attributes: { approvalLimitCents: 1_000_000 } },
      { key: 'victor', email: 'victor@northwind.example', name: 'Victor Hugo (Viewer)', role: 'viewer' },
      { key: 'mia', email: CONSULTANT.email, name: CONSULTANT.name, role: 'workflow_builder' },
    ],
    workspaces: [{ key: 'support', name: 'Customer Support' }],
    connections: [
      { name: 'crm', connectorId: 'crm' },
      { name: 'helpdesk', connectorId: 'helpdesk' },
      { name: 'billing', connectorId: 'billing' },
      { name: 'email', connectorId: 'email' },
    ],
  });
  const crm = p.sandbox.account(t.accounts.crm);
  for (const c of NORTHWIND_CUSTOMERS) crm.customers.set(c.email, { ...c });

  const endpoints: SeededTenant['endpoints'] = {};
  if (t.fresh) {
    await addKnowledge(p, t.owner, NORTHWIND_KNOWLEDGE);
    await addPolicies(p, t.tenantId, t.users.olivia, [
      {
        name: 'Support agents may use billing',
        description: 'Agents may call billing actions. Destructive ones (refunds) still need a human: platform baseline.',
        effect: 'allow',
        cedar: 'permit(principal is Agent, action in Action::"billing", resource);',
      },
      {
        name: 'Refunds above EUR 100 need approval',
        description: 'Applies to every principal, including deterministic workflows.',
        effect: 'require_approval',
        cedar: 'permit(principal, action == Action::"billing.issue_refund", resource) when { context.input has amountCents && context.input.amountCents > 10000 };',
      },
      {
        name: 'Refunds above EUR 5,000 are never automated',
        description: 'Finance processes these manually.',
        effect: 'deny',
        cedar: 'forbid(principal, action == Action::"billing.issue_refund", resource) when { context.input has amountCents && context.input.amountCents > 500000 };',
      },
    ]);
    // Monitor mode (the "discover" phase): replies to unlisted addresses still go out but are recorded for review.
    await addGovernance(p, t.tenantId, t.users.olivia, {
      egressMode: 'monitor',
      rules: [{ channel: 'email', pattern: 'example.com', note: 'Consumer customers (CRM domain)' }],
    });
    const agent = await p.agents.create(t.owner, { workspaceId: t.workspaces.support, spec: TRIAGE_SPEC });
    await p.agents.publish(t.owner, agent.id, 'Initial version');
    const wf = await p.workflows.create(t.owner, {
      workspaceId: t.workspaces.support,
      name: 'Customer email to ticket',
      description: 'Inbound email → classify → extract → triage agent (refunds need approval) → helpdesk ticket → reply.',
      definition: emailWorkflow(agent.id),
    });
    const pub = await p.workflows.publish(t.owner, wf.id, 'Initial version');
    if (pub.endpoint) endpoints.email = pub.endpoint;
  }
  const ids = await lookupIds(p, t.tenantId);
  if (!t.fresh) endpoints.email = await p.workflows.createEndpoint(t.tenantId, ids.workflows['Customer email to ticket'], 'email', null, true);
  return {
    tenantId: t.tenantId,
    slug: 'northwind',
    users: t.users,
    workspaces: t.workspaces,
    accounts: t.accounts,
    agents: { triage: ids.agents['Support Triage Agent'] },
    workflows: { email: ids.workflows['Customer email to ticket'] },
    endpoints,
  };
}

export async function seedDemo(p: Platform): Promise<DemoSeed> {
  const hanse = await seedHanse(p);
  const northwind = await seedNorthwind(p);
  return { hanse, northwind };
}
