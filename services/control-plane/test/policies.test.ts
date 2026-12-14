import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allRoutes, McpToolNameSchema, RunIdSchema, TenantIdSchema } from '@bosun/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Pack } from '../src/modules/policies/pack.ts';
import { indexRecordedCalls } from '../src/modules/policies/recordings.ts';
import { errorCode, ok, request } from './support/api.ts';
import { assets, createHarness, type Harness, manifestWorkflowDraft } from './support/harness.ts';
import { recordCall } from './support/recordings.ts';
import { connectSlack, liveInTest, WORKFLOW } from './support/scenario.ts';

/**
 * The pack variants a tenant selects: the pack guard on temporal policies, which report a selection may record,
 * where a selection applies, and which sessions a replay runs on.
 */

describe('the pack guard on temporal policies', () => {
  const dirs: string[] = [];

  /** A copy of the freight pack with its manifest changed. */
  function packWith(change: (manifest: Manifest) => void): string {
    const dir = mkdtempSync(join(tmpdir(), 'bosun-pack-'));
    dirs.push(dir);
    cpSync(assets.pack, dir, { recursive: true });
    const manifest = Manifest.parse(JSON.parse(readFileSync(join(dir, 'pack.json'), 'utf8')));
    change(manifest);
    writeFileSync(join(dir, 'pack.json'), JSON.stringify(manifest));
    return dir;
  }

  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it('loads the freight pack, whose temporal run-fee limits each have a durable twin', () => {
    const pack = new Pack(assets.pack);
    const temporal = pack.policies.filter((policy) => policy.language === 'dogwood');
    expect(temporal.length).toBeGreaterThan(0);
    for (const policy of temporal) {
      const variant = pack.variants().find((candidate) => candidate.variantId === policy.id);
      expect(variant?.parameters.perRunMinor).toEqual(expect.any(Number));
    }
  });

  it('refuses a pack with a temporal variant whose group fixes no durable limit', () => {
    const dir = packWith((manifest) => {
      const group = manifest.variantGroups[0];
      if (group !== undefined) group.id = 'run_fee_ceiling';
    });
    expect(() => new Pack(dir)).toThrow(/variant_run_fee_limit_25000 has no perRunMinor or perRunCount/);
  });

  it('refuses a pack with a temporal policy that is not a variant at all', () => {
    const dir = packWith((manifest) => {
      const permit = manifest.policies.find((policy) => policy.id === 'permit_reads');
      if (permit !== undefined) permit.language = 'dogwood';
    });
    expect(() => new Pack(dir)).toThrow(/permit_reads is not an option of a variant group/);
  });
});

describe('selecting a variant', () => {
  let h: Harness;
  const hanse = TenantIdSchema.parse('hanse');
  const northwind = TenantIdSchema.parse('northwind');

  beforeAll(async () => {
    h = await createHarness();
    await liveInTest(h);
  }, 120_000);

  afterAll(async () => {
    await h.close();
  });

  async function variants(person = 'sam') {
    return allRoutes.listPolicyVariants.response.parse(await ok(h, person, 'listPolicyVariants'));
  }

  function select(variantId: string, tool: string, reportShownRef: string) {
    return request(h, 'sam', 'selectPolicyVariant', { body: { tool, variantId, reportShownRef } });
  }

  it('records only a report of the chosen variant itself', async () => {
    const { variants: offered } = await variants();
    const [chosen, other] = offered.filter((variant) => variant.variantId !== 'variant_run_fee_limit_25000');
    if (chosen === undefined || other === undefined) throw new Error('the pack offers too few variants');
    expect(chosen.assurance).toBe('tested');
    const refused = [
      // Greenlight has not run, so no verification report exists that the person could have seen.
      chosen.verificationReportRef,
      other.replayReportRef,
      `report:${chosen.variantId}`,
      'https://example.com/report',
    ];
    for (const ref of refused) {
      const response = await select(chosen.variantId, chosen.tool, ref);
      expect([response.statusCode, errorCode(response)], ref).toEqual([400, 'validation']);
    }
    expect((await variants()).selections).toEqual([]);

    const accepted = allRoutes.selectPolicyVariant.response.parse(
      (await select(chosen.variantId, chosen.tool, chosen.replayReportRef)).json(),
    );
    expect(accepted.selection).toMatchObject({
      variantId: chosen.variantId,
      reportShownRef: chosen.replayReportRef,
    });
  });

  // The pack's one variant group limits re-weigh fees per run on tms___postCharge.
  const FEE_TOOL = 'tms___postCharge';
  const FIFTY = 'variant_run_fee_limit_50000';
  const HUNDRED = 'variant_run_fee_limit_100000';
  const prodNames = () => h.ports.policyAdmin.names('hanse', 'prod').sort();

  /** Saves the manifest workflow as its next version and compiles, evaluates and promotes it to test. */
  async function nextVersionInTest(): Promise<number> {
    const saved = allRoutes.createWorkflow.response.parse(
      await ok(h, 'ben', 'createWorkflow', { body: manifestWorkflowDraft('hf-ontology@11') }),
    );
    const version = saved.version.version;
    await ok(h, 'ben', 'compileWorkflowVersion', { params: { name: WORKFLOW, version } });
    await ok(h, 'ben', 'startEvaluation', { params: { name: WORKFLOW, version } });
    await ok(h, 'ben', 'promoteWorkflowVersion', {
      params: { name: WORKFLOW, version },
      body: { to: 'test' },
    });
    return version;
  }

  function promoteToProd(name: string, version: number) {
    return request(h, 'anna', 'promoteWorkflowVersion', { params: { name, version }, body: { to: 'prod' } });
  }

  async function bundleLimit(version: number) {
    const bundle = allRoutes.getBundle.response.parse(
      await ok(h, 'dev', 'getBundle', { params: { name: WORKFLOW, version } }),
    );
    const tool = McpToolNameSchema.parse(FEE_TOOL);
    return bundle.bundle.toolBindings.find((binding) => binding.tools.includes(tool))?.limits[tool];
  }

  /** The `policy.variant.applied` rows. The test clock stands still, so they are found by what they say, not order. */
  async function applied() {
    return h.db.tenant(hanse, (sql) =>
      sql.many(
        z.object({ subject: z.string(), details: z.record(z.string(), z.unknown()) }),
        `SELECT subject, details FROM audit_log WHERE action = 'policy.variant.applied' ORDER BY at, entry_id`,
      ),
    );
  }

  it('enforces a selection on test at once and refuses to take a version compiled before it to prod', async () => {
    const [selection] = (await variants()).selections;
    expect(selection?.variantId).toBe(FIFTY);
    expect(h.ports.policyAdmin.names('hanse', 'test')).toContain(FIFTY);
    expect(h.ports.policyAdmin.names('hanse', 'test')).not.toContain('variant_run_fee_limit_25000');

    await connectSlack(h, 'prod');
    await ok(h, 'erik', 'promoteOntologyVersion', { params: { version: 11 } });
    const before = prodNames();
    // Version 1 was compiled under the pack default, before the selection.
    const refused = await promoteToProd(WORKFLOW, 1);
    expect([refused.statusCode, errorCode(refused)]).toEqual([409, 'conflict']);
    expect(refused.json().error.details).toEqual({
      gate: true,
      reason: 'variant_mismatch',
      tool: FEE_TOOL,
      compiledVariant: 'variant_run_fee_limit_25000',
      selectedVariant: FIFTY,
    });
    expect(refused.json().error.message).toMatch(
      /compiled under variant_run_fee_limit_25000 .* now variant_run_fee_limit_50000/,
    );
    expect(prodNames()).toEqual(before);
    expect(prodNames()).not.toContain(FIFTY);
    const workflow = allRoutes.getWorkflow.response.parse(
      await ok(h, 'dev', 'getWorkflow', { params: { name: WORKFLOW } }),
    );
    expect(workflow.workflow.live.prod).toBeUndefined();
  });

  it('takes a version compiled under the selection to prod, applying its variant there with an audit row', async () => {
    const version = await nextVersionInTest();
    expect(await bundleLimit(version)).toEqual({ sumMinor: 50_000 });
    const promoted = await promoteToProd(WORKFLOW, version);
    expect(promoted.statusCode).toBe(200);
    expect(prodNames()).toContain(FIFTY);
    expect(prodNames()).not.toContain('variant_run_fee_limit_25000');
    const rows = await applied();
    const ofPromotion = rows.filter((row) =>
      JSON.stringify(row.details.cause).includes(`"version":${version}`),
    );
    expect(ofPromotion).toHaveLength(1);
    expect(ofPromotion[0]).toMatchObject({
      subject: 'prod',
      details: {
        environment: 'prod',
        added: [FIFTY],
        removed: [],
        cause: { promotion: { workflow: WORKFLOW, version } },
      },
    });
  });

  it('leaves the prod engine’s variant alone when a workflow that does not bind the tool is promoted', async () => {
    // A new selection reaches test at once; prod keeps the variant its live version was compiled under.
    const selected = allRoutes.selectPolicyVariant.response.parse(
      (await select(HUNDRED, FEE_TOOL, `/api/policies/variants/${HUNDRED}/report`)).json(),
    );
    expect(h.ports.policyAdmin.names('hanse', 'test')).toContain(HUNDRED);
    expect(selected.staleVersions).toContainEqual(
      expect.objectContaining({
        workflow: WORKFLOW,
        environment: 'prod',
        compiledVariant: FIFTY,
        selectedVariant: HUNDRED,
      }),
    );
    const before = prodNames();
    const auditRows = (await applied()).length;

    await ok(h, 'ben', 'createWorkflow', { body: lookupWorkflowDraft() });
    await ok(h, 'ben', 'compileWorkflowVersion', { params: { name: LOOKUP, version: 1 } });
    await ok(h, 'ben', 'startEvaluation', { params: { name: LOOKUP, version: 1 } });
    await ok(h, 'ben', 'promoteWorkflowVersion', {
      params: { name: LOOKUP, version: 1 },
      body: { to: 'test' },
    });
    const promoted = await promoteToProd(LOOKUP, 1);
    expect(promoted.statusCode).toBe(200);

    expect(prodNames()).toEqual(before);
    expect(prodNames()).toContain(FIFTY);
    expect(prodNames()).not.toContain(HUNDRED);
    expect(await applied()).toHaveLength(auditRows);
  });

  it('reports the live versions still compiled under the earlier selection', async () => {
    const { staleVersions } = await variants();
    const prodVersion = allRoutes.getWorkflow.response.parse(
      await ok(h, 'dev', 'getWorkflow', { params: { name: WORKFLOW } }),
    ).workflow.live.prod;
    expect(staleVersions).toContainEqual({
      workflow: WORKFLOW,
      version: prodVersion,
      environment: 'prod',
      tool: FEE_TOOL,
      compiledVariant: FIFTY,
      selectedVariant: HUNDRED,
    });
    // A workflow that does not bind the tool is never stale for it.
    expect(staleVersions?.some((stale) => stale.workflow === LOOKUP)).toBe(false);
  });

  it('refuses a prod rollback to a version compiled under another variant than the prod engine enforces', async () => {
    const previous = allRoutes.getWorkflow.response.parse(
      await ok(h, 'dev', 'getWorkflow', { params: { name: WORKFLOW } }),
    ).workflow.live.prod;
    const version = await nextVersionInTest();
    expect(await bundleLimit(version)).toEqual({ sumMinor: 100_000 });
    expect((await promoteToProd(WORKFLOW, version)).statusCode).toBe(200);
    expect(prodNames()).toContain(HUNDRED);
    expect(prodNames()).not.toContain(FIFTY);
    const ofPromotion = (await applied()).filter(
      (row) => row.subject === 'prod' && JSON.stringify(row.details.cause).includes(`"version":${version}`),
    );
    expect(ofPromotion.map((row) => row.details)).toEqual([
      expect.objectContaining({ added: [HUNDRED], removed: [FIFTY] }),
    ]);

    const refused = await request(h, 'anna', 'rollbackWorkflow', {
      params: { name: WORKFLOW },
      body: { environment: 'prod' },
    });
    expect([refused.statusCode, errorCode(refused)]).toEqual([409, 'conflict']);
    expect(refused.json().error.details).toEqual({
      gate: true,
      reason: 'variant_mismatch',
      tool: FEE_TOOL,
      compiledVariant: FIFTY,
      enforcedVariant: HUNDRED,
    });
    const workflow = allRoutes.getWorkflow.response.parse(
      await ok(h, 'dev', 'getWorkflow', { params: { name: WORKFLOW } }),
    ).workflow;
    expect(workflow.live.prod).toBe(version);
    expect(previous).not.toBe(version);
    expect(prodNames()).toContain(HUNDRED);
  });

  it('installs the option a version was compiled under, even when the selection changes during the promotion', async () => {
    const reportOf = (variantId: string) => `/api/policies/variants/${variantId}/report`;
    expect((await select(FIFTY, FEE_TOOL, reportOf(FIFTY))).statusCode).toBe(200);
    const version = await nextVersionInTest();
    expect(await bundleLimit(version)).toEqual({ sumMinor: 50_000 });
    expect(prodNames()).toContain(HUNDRED);

    // The gate passes (compiled under FIFTY, FIFTY selected); then, while the state machine deploys, someone
    // selects HUNDRED. Prod must get what the version was compiled under, not what is selected by then.
    h.ports.stateMachines.duringNextDeploy = async () => {
      expect((await select(HUNDRED, FEE_TOOL, reportOf(HUNDRED))).statusCode).toBe(200);
    };
    expect((await promoteToProd(WORKFLOW, version)).statusCode).toBe(200);
    expect(h.ports.stateMachines.duringNextDeploy).toBeUndefined();

    expect(prodNames()).toContain(FIFTY);
    expect(prodNames()).not.toContain(HUNDRED);
    const ofPromotion = (await applied()).filter(
      (row) => row.subject === 'prod' && JSON.stringify(row.details.cause).includes(`"version":${version}`),
    );
    expect(ofPromotion.map((row) => row.details)).toEqual([
      expect.objectContaining({ environment: 'prod', added: [FIFTY], removed: [HUNDRED] }),
    ]);
    const { staleVersions } = await variants();
    expect(staleVersions).toContainEqual({
      workflow: WORKFLOW,
      version,
      environment: 'prod',
      tool: FEE_TOOL,
      compiledVariant: FIFTY,
      selectedVariant: HUNDRED,
    });
  });

  it('replays the pack’s synthetic sessions, and says so, while the tenant has no recordings', async () => {
    const report = allRoutes.getVariantReport.response.parse(
      await ok(h, 'sam', 'getVariantReport', { params: { variantId: 'variant_run_fee_limit_50000' } }),
    );
    expect(report.replay).toMatchObject({ synthetic: true, source: 'pack_fixtures' });
    expect(report.replay.sessions.every((session) => session.synthetic)).toBe(true);
  });

  it('replays the tenant’s own recorded calls once it has some, and never another tenant’s', async () => {
    const runId = RunIdSchema.parse('run_01J00000000000000000000001');
    recordCall(h.ports.objects, {
      tenantId: hanse,
      runId,
      tool: 'tms___getShipment',
      input: { reference: 'HF-SEA-20001' },
      at: '2026-12-10T08:00:00.000Z',
      answer: { verdict: 'allow', outcome: 'success' },
    });
    await indexRecordedCalls(h.deps, { tenantId: hanse, environment: 'test', runId });

    const report = allRoutes.getVariantReport.response.parse(
      await ok(h, 'sam', 'getVariantReport', { params: { variantId: 'variant_run_fee_limit_50000' } }),
    );
    expect(report.replay).toMatchObject({ synthetic: false, source: 'tenant_recordings' });
    expect(report.replay.sessions.map((session) => session.sessionId)).toEqual([runId]);
    expect(report.replay.sessions.every((session) => !session.synthetic)).toBe(true);

    // Northwind has no recordings: it gets the pack's sessions, and Hanse's row is not visible to it.
    const theirs = await h.services.policies.replaySessions(northwind, 'test');
    expect(theirs.source).toBe('pack_fixtures');
    expect(theirs.sessions.map((session) => session.id)).not.toContain(runId);
    const seen = await h.db.tenant(northwind, (sql) =>
      sql.one(z.object({ count: z.coerce.number() }), 'SELECT count(*) AS count FROM recorded_sessions'),
    );
    expect(seen.count).toBe(0);
  });
});

/** The parts of `pack.json` the guard tests change; everything else passes through. */
const Manifest = z.looseObject({
  policies: z.array(z.looseObject({ id: z.string(), language: z.string() })),
  variantGroups: z.array(z.looseObject({ id: z.string() })),
});
type Manifest = z.infer<typeof Manifest>;

/** A workflow that reads a booking and binds no variant group's tool. */
const LOOKUP = 'booking-lookup';

function lookupWorkflowDraft(): ReturnType<typeof manifestWorkflowDraft> {
  const draft = manifestWorkflowDraft('hf-ontology@11');
  const spec = draft.spec as { metadata: Record<string, unknown>; steps: { id: string }[] };
  return {
    ...draft,
    spec: {
      ...draft.spec,
      metadata: { ...spec.metadata, name: LOOKUP, description: 'Reads the booking a manifest names.' },
      agents: [],
      steps: spec.steps.filter((step) => step.id === 'fetch-booking'),
    },
  };
}
