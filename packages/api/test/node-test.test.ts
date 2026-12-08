import { beforeAll, describe, expect, it } from 'vitest';
import { setup, type Ctx } from './helpers';

/**
 * "Test step" in the workflow editor: one node of the draft runs in isolation against sample data. Logic and model
 * nodes execute; connector nodes are a dry run that never reaches the external system and never creates an approval.
 */
describe('testing a single workflow node', () => {
  let c: Ctx;
  let wf: string;
  beforeAll(async () => {
    c = await setup();
    wf = c.seed.hanse.workflows.manifest;
  });

  const test = (nodeId: string, body: unknown = {}, user = 'ben') => c.as('hanse', user, 'POST', `/api/workflows/${wf}/nodes/${nodeId}/test`, body);

  it('executes an extraction node against the trigger sample', async () => {
    const r = await test('extract');
    expect(r.status).toBe(200);
    expect(r.body.mode).toBe('executed');
    expect(r.body.output.totalGrossWeightKg).toBe(19_700);
    expect(r.body.output.containers).toHaveLength(2);
  });

  it('executes a business-rules node with upstream outputs supplied by the user', async () => {
    const nodes = {
      extract: { totalGrossWeightKg: 19_700, totalPieces: 1_240, containers: [{ containerNumber: 'MSKU1234565' }] },
      booking: { declaredWeightKg: 15_000, pieces: 1_240 },
    };
    const r = await test('check', { nodes });
    expect(r.body.mode).toBe('executed');
    expect(r.body.port).toBe('invalid');
    expect(r.body.output.issues.some((i: { ruleId: string }) => i.ruleId === 'weight')).toBe(true);
  });

  it('dry-runs a connector node: schema and policy are checked, nothing is sent and no approval is created', async () => {
    const before = JSON.stringify(c.sandbox('hanse', 'tms').shipments);
    const approvalsBefore = (await c.as('hanse', 'anna', 'GET', '/api/approvals')).body.length;
    const r = await test('mark_verified', { nodes: { extract: { shipmentRef: 'HF-SEA-10027', manifestNumber: 'MNF-1' } } });
    expect(r.status).toBe(200);
    expect(r.body.mode).toBe('dry_run');
    expect(r.body.preview.toolRef).toBe('tms.update_shipment');
    expect(['would_execute', 'would_require_approval']).toContain(r.body.preview.outcome);
    expect(r.body.preview.decision).toBeDefined();
    expect(JSON.stringify(c.sandbox('hanse', 'tms').shipments)).toBe(before);
    expect((await c.as('hanse', 'anna', 'GET', '/api/approvals')).body.length).toBe(approvalsBefore);
  });

  it('reports invalid input from the dry run instead of calling the system', async () => {
    const r = await test('booking', { nodes: { extract: { shipmentRef: 42 } } });
    expect(r.body.mode).toBe('dry_run');
    expect(r.body.preview.outcome).toBe('invalid');
  });

  it('refuses to run nodes that are not testable alone and requires run permission', async () => {
    expect((await test('investigate')).body.mode).toBe('not_testable');
    expect((await test('store_manifest')).body.mode).toBe('not_testable');
    expect((await test('extract', {}, 'vic')).status).toBe(403);
    expect((await test('nope')).status).toBe(404);
  });
});
