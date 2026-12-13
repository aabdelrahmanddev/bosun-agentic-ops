import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DEMO_TOOL_CATALOGUE } from '@bosun/contracts';
import { buildSchema, type FieldSpec, validatePolicySet } from '@bosun/policy-kit';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadCustomExamples, loadSessions, selectPolicies } from '../src/index.ts';
import { DEMO_VARIANT, type Freight, loadFreight } from './support.ts';

let freight: Freight;
beforeAll(async () => {
  freight = await loadFreight();
});

describe('the freight-forwarding pack', () => {
  it('is version 0.1.0 with 6 baseline, 9 permit, 3 variant and 7 ceiling policies', () => {
    const { manifest } = freight.pack;
    expect(manifest.name).toBe('freight-forwarding');
    expect(manifest.version).toBe('0.1.0');
    const count = (kind: string) => manifest.policies.filter((policy) => policy.kind === kind).length;
    expect([count('baseline'), count('permit'), count('variant'), count('ceiling')]).toEqual([6, 9, 3, 7]);
  });

  it('states for every policy its id, its rule in plain language and where the rule comes from', () => {
    for (const policy of freight.pack.templates) {
      expect(policy.template, policy.file).toMatch(new RegExp(`^// id: ${policy.id}\\n// rule: \\S`));
      expect(policy.template, policy.file).toMatch(/^\/\/ provenance: \S/m);
      expect(policy.template.match(/\{\{gatewayArn\}\}/g), policy.file).toHaveLength(1);
    }
  });

  it('keeps temporal conditions to the variants: every other policy is plain Cedar', () => {
    for (const policy of freight.pack.manifest.policies) {
      expect(policy.language, policy.id).toBe(policy.kind === 'variant' ? 'dogwood' : 'cedar');
    }
  });

  it('validates every policy against the gateway schema, with no error and no warning', () => {
    const { baseline, permits, variants, ceiling } = freight.rendered;
    const everything = [...baseline, ...permits, ...variants, ...ceiling];
    expect(everything).toHaveLength(freight.pack.manifest.policies.length);
    expect(validatePolicySet(everything, freight.schema)).toEqual([]);
    expect(validatePolicySet(freight.demo.enforced, freight.schema)).toEqual([]);
  });

  it('types every tool argument as the platform tool catalogue does, so policies test the real shapes', () => {
    const catalogue = buildSchema(
      DEMO_TOOL_CATALOGUE.map((tool) => ({ name: tool.mcpName, inputSchema: tool.inputSchema })),
    );
    const byName = (fields: readonly FieldSpec[]) => [...fields].sort((a, b) => a.name.localeCompare(b.name));
    for (const tool of freight.schema.tools) {
      const expected = catalogue.tools.find((entry) => entry.name === tool.name);
      expect(expected, `${tool.name} is not in the tool catalogue`).toBeDefined();
      expect(byName(tool.fields), tool.name).toEqual(byName(expected?.fields ?? []));
    }
  });

  it('validates the custom examples and their property against the gateway schema', () => {
    expect(validatePolicySet(Object.values(freight.custom), freight.schema)).toEqual([]);
  });

  it('claims no verification: every label is "tested" and no Greenlight report exists', () => {
    const { manifest, dir, verificationReportExists } = freight.pack;
    expect(manifest.verification.status).toBe('not_run');
    expect(manifest.verification.reportPath).toBe('reports/greenlight-verification.json');
    expect(existsSync(join(dir, manifest.verification.reportPath))).toBe(false);
    expect(verificationReportExists).toBe(false);
    for (const policy of manifest.policies) {
      expect(policy.label, policy.id).toBe('tested');
      expect(policy.verification.status, policy.id).toBe('not_run');
    }
    for (const example of loadCustomExamples()) expect(example.label, example.id).toBe('analysed');
  });

  it('offers the per-run fee limit in three variants and defaults to the tightest', () => {
    expect(freight.pack.manifest.variantGroups).toEqual([
      {
        id: 'run_fee_limit',
        title: 'Re-weigh fees per run without approval',
        tool: 'tms___postCharge',
        options: [
          'variant_run_fee_limit_25000',
          'variant_run_fee_limit_50000',
          'variant_run_fee_limit_100000',
        ],
        default: 'variant_run_fee_limit_25000',
      },
    ]);
    const byDefault = selectPolicies(freight.pack, freight.rendered);
    expect(byDefault.variants).toEqual({ run_fee_limit: 'variant_run_fee_limit_25000' });
    expect(freight.demo.variants).toEqual({ run_fee_limit: DEMO_VARIANT });
  });

  it('puts exactly one variant of a group in a tenant set, under the whole baseline', () => {
    const { tenant, enforced } = freight.demo;
    expect(tenant.filter((policy) => policy.kind === 'variant').map((policy) => policy.id)).toEqual([
      DEMO_VARIANT,
    ]);
    expect(tenant.some((policy) => policy.kind === 'baseline' || policy.kind === 'ceiling')).toBe(false);
    expect(enforced.filter((policy) => policy.kind === 'baseline')).toHaveLength(6);
    expect(enforced.some((policy) => policy.kind === 'ceiling')).toBe(false);
  });

  it('refuses a choice that is not an option of its group', () => {
    const choose = (choices: Record<string, string>) => () =>
      selectPolicies(freight.pack, freight.rendered, choices);
    expect(choose({ run_fee_limit: 'permit_reads' })).toThrowError(/not an option/);
    expect(choose({ no_such_group: DEMO_VARIANT })).toThrowError(/unknown variant group/);
  });

  it('ships seven recorded sessions, each marked synthetic', () => {
    const sessions = loadSessions();
    expect(sessions).toHaveLength(7);
    for (const session of sessions) expect(session.synthetic, session.id).toBe(true);
  });
});
