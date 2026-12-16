import { type AnyRouteName, allRoutes, TenantIdSchema } from '@bosun/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { type CallInput, errorCode, ok, request } from './support/api.ts';
import { queueMessage } from './support/events.ts';
import { createHarness, type Harness } from './support/harness.ts';
import {
  completedRunEvents,
  liveInTest,
  project,
  requestApproval,
  startRun,
  WORKFLOW,
} from './support/scenario.ts';

/**
 * Northwind's owner against everything of Hanse's: through the API every foreign id is a 404, and in Northwind's
 * tenant transaction the database shows no Hanse row in any tenant-owned table.
 */

let h: Harness;
const ids = {
  runId: '',
  approvalId: '',
  connectionId: '',
  policyId: '',
  pipelineId: '',
  operatorRequestId: '',
};

beforeAll(async () => {
  h = await createHarness();
  const live = await liveInTest(h);
  ids.runId = await startRun(h, live.sample);
  await project(h, completedRunEvents(h, ids.runId, live.bundleHash));
  ids.approvalId = await requestApproval(h, ids.runId, { amountMinor: 45_000 });
  const connections = allRoutes.listConnections.response.parse(
    await ok(h, 'anna', 'listConnections', { query: { environment: 'test' } }),
  );
  ids.connectionId = connections.connections[0]?.connectionId ?? '';
  const policies = allRoutes.listPolicies.response.parse(await ok(h, 'anna', 'listPolicies'));
  ids.policyId = policies.policies[0]?.policyId ?? '';
  const parked = await h.services.operators.intake(
    queueMessage({
      kind: 'operator',
      tenantId: 'hanse',
      environment: 'test',
      runId: ids.runId,
      stepId: 'post-fees',
      reason: 'outcome_unknown',
      requestedAt: h.clock.now().toISOString(),
      taskToken: 'hanse-operator-token',
    }),
  );
  expect(parked).toBe(true);
  const requests = allRoutes.listOperatorRequests.response.parse(
    await ok(h, 'carla', 'listOperatorRequests'),
  );
  ids.operatorRequestId = requests.requests[0]?.requestId ?? '';
}, 120_000);

afterAll(async () => {
  await h.close();
});

describe('through the API', () => {
  const foreign = (): [AnyRouteName, CallInput][] => [
    ['getWorkflow', { params: { name: WORKFLOW } }],
    ['getWorkflowVersion', { params: { name: WORKFLOW, version: 1 } }],
    ['getBundle', { params: { name: WORKFLOW, version: 1 } }],
    ['compileWorkflowVersion', { params: { name: WORKFLOW, version: 1 } }],
    ['promoteWorkflowVersion', { params: { name: WORKFLOW, version: 1 }, body: { to: 'test' } }],
    ['getWorkflowTrigger', { params: { name: WORKFLOW } }],
    ['getRun', { params: { runId: ids.runId } }],
    ['listRunEvents', { params: { runId: ids.runId } }],
    ['listRunEvents', { params: { runId: ids.runId }, headers: { accept: 'text/event-stream' } }],
    ['getRunTrace', { params: { runId: ids.runId } }],
    ['getRunCost', { params: { runId: ids.runId } }],
    ['verifyRunAudit', { params: { runId: ids.runId } }],
    ['cancelRun', { params: { runId: ids.runId }, body: { reason: 'Not mine to cancel.' } }],
    ['getApproval', { params: { approvalId: ids.approvalId } }],
    ['getApprovalEvidence', { params: { approvalId: ids.approvalId } }],
    ['decideApproval', { params: { approvalId: ids.approvalId }, body: { verdict: 'approve' } }],
    [
      'testConnection',
      { params: { connectionId: ids.connectionId }, body: { tool: 'tms___getShipment', input: {} } },
    ],
    [
      'setPolicyActivation',
      { params: { policyId: ids.policyId }, body: { environment: 'test', mode: 'ENFORCE' } },
    ],
    ['reviewOntologyElement', { body: { iri: 'hf:CustomerTier', verdict: 'reject' } }],
    ['promoteOntologyVersion', { params: { version: 11 } }],
    ['getOperatorRequest', { params: { requestId: ids.operatorRequestId } }],
    [
      'decideOperatorRequest',
      { params: { requestId: ids.operatorRequestId }, body: { decision: 'abandon', reason: 'Not mine.' } },
    ],
  ];

  it('answers 404 for every Hanse resource asked for by Northwind', async () => {
    for (const [name, input] of foreign()) {
      const response = await request(h, 'nora', name, input);
      expect(response.statusCode, `${name}: ${response.body}`).toBe(404);
      expect(errorCode(response)).toBe('not_found');
    }
  });

  it('lists nothing of Hanse for Northwind', async () => {
    const runs = allRoutes.listRuns.response.parse(await ok(h, 'nora', 'listRuns'));
    expect(runs.runs).toEqual([]);
    const workflows = allRoutes.listWorkflows.response.parse(await ok(h, 'nora', 'listWorkflows'));
    expect(workflows.workflows).toEqual([]);
    const approvals = allRoutes.listApprovals.response.parse(await ok(h, 'nora', 'listApprovals'));
    expect(approvals.approvals).toEqual([]);
    const decisions = allRoutes.listDecisions.response.parse(
      await ok(h, 'nora', 'listDecisions', { query: { environment: 'test' } }),
    );
    expect(decisions.decisions).toEqual([]);
    const elements = allRoutes.listOntologyElements.response.parse(
      await ok(h, 'nora', 'listOntologyElements', { query: { layer: 'extension' } }),
    );
    expect(elements.elements).toEqual([]);
    const policies = allRoutes.listPolicies.response.parse(await ok(h, 'nora', 'listPolicies'));
    expect(policies.policies.every((policy) => policy.tenantId === 'northwind')).toBe(true);
    const connections = allRoutes.listConnections.response.parse(await ok(h, 'nora', 'listConnections'));
    expect(connections.connections.every((connection) => connection.tenantId === 'northwind')).toBe(true);
    const parked = allRoutes.listOperatorRequests.response.parse(await ok(h, 'nora', 'listOperatorRequests'));
    expect(parked.requests).toEqual([]);
  });

  it('left the Hanse run and approval untouched', async () => {
    const run = allRoutes.getRun.response.parse(
      await ok(h, 'dev', 'getRun', { params: { runId: ids.runId } }),
    );
    expect(run.run.status).toBe('completed');
    const approval = allRoutes.getApproval.response.parse(
      await ok(h, 'carla', 'getApproval', { params: { approvalId: ids.approvalId } }),
    );
    expect(approval.approval.state).toBe('pending');
    const parked = allRoutes.getOperatorRequest.response.parse(
      await ok(h, 'carla', 'getOperatorRequest', { params: { requestId: ids.operatorRequestId } }),
    );
    expect(parked.request.state).toBe('open');
    expect(h.ports.executions.taskResults.map((result) => result.taskToken)).not.toContain(
      'hanse-operator-token',
    );
  });
});

const TableRow = z.object({ table_name: z.string() });

describe('at the database', () => {
  it('forces row-level security on every table with a tenant_id', async () => {
    const tables = await h.db.pg.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      policies: number;
    }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
              (SELECT count(*)::int FROM pg_policies p WHERE p.tablename = c.relname AND p.schemaname = 'public') AS policies
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
          AND EXISTS (SELECT 1 FROM information_schema.columns col
                       WHERE col.table_schema = 'public' AND col.table_name = c.relname AND col.column_name = 'tenant_id')`,
    );
    expect(tables.rows.length).toBeGreaterThan(25);
    const weak = tables.rows.filter(
      (row) => !row.relrowsecurity || !row.relforcerowsecurity || row.policies === 0,
    );
    expect(weak.map((row) => row.relname)).toEqual([]);
  });

  it('every policy checks both USING and WITH CHECK against app.tenant_id', async () => {
    const policies = await h.db.pg.query<{
      tablename: string;
      qual: string | null;
      with_check: string | null;
    }>(`SELECT tablename, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND cmd = 'ALL'`);
    const weak = policies.rows.filter(
      (row) => !row.qual?.includes('app.tenant_id') || !row.with_check?.includes('app.tenant_id'),
    );
    expect(weak.map((row) => row.tablename)).toEqual([]);
  });

  it('the application role cannot bypass row-level security and owns no table', async () => {
    const role = await h.db.pg.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
      `SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'bosun_app'`,
    );
    expect(role.rows[0]).toEqual({ rolbypassrls: false, rolsuper: false });
    const owned = await h.db.pg.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tableowner = 'bosun_app'`,
    );
    expect(owned.rows).toEqual([]);
  });

  it("shows no Hanse row in Northwind's transaction, in any tenant-owned table", async () => {
    // The catalog, read as the owner: information_schema would show only the tables a role may read.
    const tables = TableRow.array().parse(
      (
        await h.db.pg.query(
          `SELECT c.relname::text AS table_name FROM pg_attribute a
             JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attname = 'tenant_id' AND NOT a.attisdropped
            ORDER BY 1`,
        )
      ).rows,
    );
    expect(tables.length).toBeGreaterThan(25);
    let hanseRowsSeenByHanse = 0;
    for (const { table_name: table } of tables) {
      const count = z.object({ count: z.coerce.number() });
      const seen = await h.db.tenant(asTenant('northwind'), (sql) =>
        sql.one(count, `SELECT count(*) AS count FROM ${table} WHERE tenant_id = 'hanse'`),
      );
      expect(seen.count, table).toBe(0);
      const own = await h.db.tenant(asTenant('hanse'), (sql) =>
        sql.one(count, `SELECT count(*) AS count FROM ${table} WHERE tenant_id = 'hanse'`),
      );
      hanseRowsSeenByHanse += own.count;
    }
    // The check is not vacuous: Hanse sees its own rows.
    expect(hanseRowsSeenByHanse).toBeGreaterThan(100);
  });

  it("refuses to write a row for another tenant from a tenant's transaction", async () => {
    await expect(
      h.db.tenant(asTenant('northwind'), (sql) =>
        sql.exec(
          `INSERT INTO audit_log (tenant_id, entry_id, actor, action, subject) VALUES ('hanse', 'aud_x', 'x', 'x', 'x')`,
        ),
      ),
    ).rejects.toThrow(/row-level security/);
  });
});

function asTenant(id: string) {
  return TenantIdSchema.parse(id);
}
