import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allRoutes, RunIdSchema, TenantIdSchema } from '@bosun/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Pack } from '../src/modules/policies/pack.ts';
import { indexRecordedCalls } from '../src/modules/policies/recordings.ts';
import { errorCode, ok, request } from './support/api.ts';
import { assets, createHarness, type Harness } from './support/harness.ts';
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

  it('enforces on test at once and leaves prod until a version is promoted there', async () => {
    const [selection] = (await variants()).selections;
    const chosen = selection?.variantId ?? '';
    expect(h.ports.policyAdmin.names('hanse', 'test')).toContain(chosen);
    expect(h.ports.policyAdmin.names('hanse', 'test')).not.toContain('variant_run_fee_limit_25000');
    expect(h.ports.policyAdmin.names('hanse', 'prod')).not.toContain(chosen);

    await connectSlack(h, 'prod');
    await ok(h, 'erik', 'promoteOntologyVersion', { params: { version: 11 } });
    await ok(h, 'anna', 'promoteWorkflowVersion', {
      params: { name: WORKFLOW, version: 1 },
      body: { to: 'prod' },
    });
    expect(h.ports.policyAdmin.names('hanse', 'prod')).toContain(chosen);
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
