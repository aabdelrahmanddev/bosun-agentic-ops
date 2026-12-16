import {
  allRoutes,
  type DeploymentRecord,
  DeploymentRecordSchema,
  deploymentRecordObjectKey,
  TenantIdSchema,
} from '@bosun/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ok, request } from './support/api.ts';
import { createHarness, type Harness, manifestWorkflowDraft, SUBJECTS } from './support/harness.ts';
import { connectSlack, WORKFLOW } from './support/scenario.ts';

/**
 * The deployment record the executor refuses to run without (`DeploymentRecordSchema`): written by the deployer on
 * every promotion, rollback and tool-target connection, from the registry, inside the transaction that makes the
 * change visible.
 */

let h: Harness;
const hanse = TenantIdSchema.parse('hanse');
const TEST_KEY = deploymentRecordObjectKey(hanse, 'test');
const DetailsRow = z.object({ action: z.string(), details: z.record(z.string(), z.unknown()) });

beforeAll(async () => {
  h = await createHarness();
  await ok(h, 'erik', 'publishOntologyVersion');
}, 120_000);

afterAll(async () => {
  await h.close();
});

/** The record in the bucket, parsed as the executor parses it. */
function stored(key = TEST_KEY): DeploymentRecord {
  const text = h.ports.objects.text(key);
  if (text === undefined) throw new Error(`no record at ${key}`);
  return DeploymentRecordSchema.parse(JSON.parse(text));
}

async function compiledVersion(): Promise<{ version: number; bundleHash: string }> {
  const saved = allRoutes.createWorkflow.response.parse(
    await ok(h, 'ben', 'createWorkflow', { body: manifestWorkflowDraft('hf-ontology@11') }),
  );
  const version = saved.version.version;
  const compiled = allRoutes.compileWorkflowVersion.response.parse(
    await ok(h, 'ben', 'compileWorkflowVersion', { params: { name: WORKFLOW, version } }),
  );
  if (compiled.bundleHash === undefined) throw new Error(JSON.stringify(compiled.issues));
  await ok(h, 'ben', 'startEvaluation', { params: { name: WORKFLOW, version } });
  return { version, bundleHash: compiled.bundleHash };
}

function promote(version: number) {
  return request(h, 'ben', 'promoteWorkflowVersion', {
    params: { name: WORKFLOW, version },
    body: { to: 'test' },
  });
}

async function liveInTest(): Promise<number | undefined> {
  const workflow = allRoutes.getWorkflow.response.parse(
    await ok(h, 'dev', 'getWorkflow', { params: { name: WORKFLOW } }),
  );
  return workflow.workflow.live.test;
}

describe('the deployment record', () => {
  let first: { version: number; bundleHash: string };
  let second: { version: number; bundleHash: string };

  it('is written when a tool target is connected, with the connection behind each target', async () => {
    const before = h.ports.objects.records.length;
    await connectSlack(h, 'test');
    expect(h.ports.objects.records.length).toBeGreaterThan(before);
    const connections = allRoutes.listConnections.response.parse(
      await ok(h, 'anna', 'listConnections', { query: { environment: 'test' } }),
    );
    const slack = connections.connections.find((connection) => connection.target === 'slack');
    expect(slack?.status).toBe('connected');
    const record = stored();
    expect(record).toMatchObject({ tenantId: 'hanse', environment: 'test' });
    expect(Object.entries(record.connections)).toContainEqual(['slack', slack?.connectionId]);
    // Every connected tool target of the environment, and nothing that is not one.
    const targets = connections.connections
      .filter((connection) => connection.type === 'tool_target' && connection.status === 'connected')
      .map((connection) => connection.target)
      .sort();
    expect(Object.keys(record.connections).sort()).toEqual(targets);
    expect(record.bundles).toEqual({});
  });

  it('refuses a promotion whose record cannot be written, and moves no pointer', async () => {
    first = await compiledVersion();
    h.ports.objects.failNextRecord = true;
    const failed = await promote(first.version);
    expect(failed.statusCode).toBe(500);
    expect(await liveInTest()).toBeUndefined();
    const version = allRoutes.getWorkflowVersion.response.parse(
      await ok(h, 'dev', 'getWorkflowVersion', { params: { name: WORKFLOW, version: first.version } }),
    );
    expect(version.version.stage).toBe('draft');
    expect(stored().bundles).toEqual({});
  });

  it('lists the promoted bundle with its author once the version is live', async () => {
    const response = await promote(first.version);
    expect(response.statusCode, response.body).toBe(200);
    expect(await liveInTest()).toBe(first.version);
    expect(stored().bundles).toEqual({
      [first.bundleHash]: { workflow: `${WORKFLOW}@${first.version}`, authoredBy: SUBJECTS.ben },
    });
  });

  it('keeps every version deployed in the environment, so a run of the earlier one keeps its author', async () => {
    second = await compiledVersion();
    expect(second.bundleHash).not.toBe(first.bundleHash);
    expect((await promote(second.version)).statusCode).toBe(200);
    const record = stored();
    expect(Object.keys(record.bundles).sort()).toEqual([first.bundleHash, second.bundleHash].sort());
    expect(record.bundles[second.bundleHash]?.workflow).toBe(`${WORKFLOW}@${second.version}`);
  });

  it('is written again on rollback with the same content: idempotent', async () => {
    const before = stored();
    const writes = h.ports.objects.records.length;
    h.clock.advance(1_000);
    allRoutes.rollbackWorkflow.response.parse(
      await ok(h, 'ben', 'rollbackWorkflow', { params: { name: WORKFLOW }, body: { environment: 'test' } }),
    );
    expect(await liveInTest()).toBe(first.version);
    expect(h.ports.objects.records.length).toBe(writes + 1);
    const after = stored();
    expect(after.updatedAt > before.updatedAt).toBe(true);
    const { updatedAt: _a, ...beforeContent } = before;
    const { updatedAt: _b, ...afterContent } = after;
    expect(afterContent).toEqual(beforeContent);
  });

  it('is written per environment, and only for the tenant that changed', async () => {
    const prodKey = deploymentRecordObjectKey(hanse, 'prod');
    expect(h.ports.objects.text(prodKey)).toBeUndefined();
    await connectSlack(h, 'prod');
    const prod = stored(prodKey);
    expect(prod.environment).toBe('prod');
    // Nothing is deployed in prod yet; the test environment's bundles are not listed there.
    expect(prod.bundles).toEqual({});
    expect(h.ports.objects.records.every((record) => record.tenantId === 'hanse')).toBe(true);
    expect(h.ports.objects.text(deploymentRecordObjectKey(TenantIdSchema.parse('northwind'), 'test'))).toBe(
      undefined,
    );
  });

  it('records the object it wrote in the audit entry of the promotion', async () => {
    const entries = await h.db.tenant(hanse, (sql) =>
      sql.many(
        DetailsRow,
        `SELECT action, details FROM audit_log WHERE action IN ('workflow.promoted', 'workflow.rolled_back')`,
      ),
    );
    expect(entries.length).toBeGreaterThanOrEqual(3);
    for (const entry of entries) expect(entry.details.deploymentRecord).toBe(TEST_KEY);
  });
});
