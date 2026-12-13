import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { App } from 'aws-cdk-lib';
import { describe, expect, it } from 'vitest';
import { assertUnambiguousTenantIds, readDeployInputs } from '../lib/app.ts';
import { loadStage, PLACEHOLDER_ACCOUNT, resolveStageName } from '../lib/config.ts';
import { foundationModelId, pinnedModelIds } from '../lib/models.ts';
import { loadPolicyPack, policyApplies } from '../lib/policy-pack.ts';

describe('stage configuration', () => {
  it('resolves the stage from context, then the environment, then dev', () => {
    expect(resolveStageName('demo', { BOSUN_STAGE: 'dev' })).toBe('demo');
    expect(resolveStageName(undefined, { BOSUN_STAGE: 'demo' })).toBe('demo');
    expect(resolveStageName(undefined, {})).toBe('dev');
    expect(() => resolveStageName('prod', {})).toThrow();
  });

  it('never invents an account: without one it uses the placeholder and says why it cannot deploy', () => {
    const loaded = loadStage('dev', {});
    expect(loaded.config.accounts).toEqual({
      cell: PLACEHOLDER_ACCOUNT,
      pool: PLACEHOLDER_ACCOUNT,
      sandbox: PLACEHOLDER_ACCOUNT,
    });
    expect(loaded.synthOnly).toHaveLength(4);
  });

  it('takes accounts from BOSUN_ACCOUNT_* and falls back to the account of the credentials', () => {
    const loaded = loadStage('demo', {
      BOSUN_ACCOUNT_POOL: '222222222222',
      CDK_DEFAULT_ACCOUNT: '111111111111',
      BOSUN_OWNER_EMAIL: 'owner@example.com',
    });
    expect(loaded.config.accounts).toEqual({
      cell: '111111111111',
      pool: '222222222222',
      sandbox: '111111111111',
    });
    expect(loaded.config.ownerEmail).toBe('owner@example.com');
    expect(loaded.synthOnly).toEqual([]);
  });

  it('treats the placeholder account as no account even when it is given explicitly', () => {
    const loaded = loadStage('dev', {
      CDK_DEFAULT_ACCOUNT: PLACEHOLDER_ACCOUNT,
      BOSUN_OWNER_EMAIL: 'owner@example.com',
    });
    expect(loaded.synthOnly).toHaveLength(3);
  });

  it('pins the two models, each the fallback of the other, in us-east-1 with a 100 USD budget', () => {
    for (const stage of ['dev', 'demo'] as const) {
      const { config } = loadStage(stage, {});
      expect(config.region).toBe('us-east-1');
      expect(config.models.extract).toEqual({
        modelId: 'us.anthropic.claude-haiku-5-5',
        fallbackModelId: 'us.anthropic.claude-sonnet-5-5',
      });
      expect(config.models.agent).toEqual({
        modelId: 'us.anthropic.claude-sonnet-5-5',
        fallbackModelId: 'us.anthropic.claude-haiku-5-5',
      });
      expect(config.budget).toEqual({ monthlyUsd: 100, actualAlertPct: [60, 85], forecastAlertPct: [100] });
      expect(config.tenants.map((tenant) => tenant.id)).toEqual(['hanse', 'northwind', 'studio']);
      expect(pinnedModelIds(config.models)).toHaveLength(2);
    }
  });

  it('derives the foundation model of an inference profile', () => {
    expect(foundationModelId('us.anthropic.claude-haiku-5-5')).toBe('anthropic.claude-haiku-5-5');
    expect(() => foundationModelId('claude')).toThrow();
  });

  it('refuses tenant ids that are ambiguous in resource names', () => {
    expect(() => assertUnambiguousTenantIds(['hanse', 'northwind', 'studio'])).not.toThrow();
    expect(() => assertUnambiguousTenantIds(['hanse', 'hanseatic'])).not.toThrow();
    expect(() => assertUnambiguousTenantIds(['hanse', 'hanse-eu'])).toThrow(/ambiguous/);
  });
});

describe('deploy inputs from context', () => {
  const read = (context: Record<string, string>) => readDeployInputs(new App({ context }).node);
  const digest = `sha256:${'a'.repeat(64)}`;

  it('is empty without context', () => {
    expect(read({})).toEqual({});
  });

  it('reads and validates each value', () => {
    expect(
      read({
        controlPlaneImageDigest: digest,
        webOrigin: 'https://d111111abcdef8.cloudfront.net',
        slackTenants: 'hanse, northwind',
        mailFrom: 'notifications@example.com',
      }),
    ).toEqual({
      controlPlaneImageDigest: digest,
      webOrigin: 'https://d111111abcdef8.cloudfront.net',
      slackTenants: ['hanse', 'northwind'],
      mailFrom: 'notifications@example.com',
    });
  });

  it('stops on a malformed digest, key, origin or connection', () => {
    expect(() => read({ agentHostImageDigest: 'latest' })).toThrow(/agentHostImageDigest/);
    expect(() => read({ runContextPublicKey: 'not base64!' })).toThrow(/runContextPublicKey/);
    expect(() => read({ webOrigin: 'http://example.com' })).toThrow(/webOrigin/);
    expect(() => read({ sandboxConnection: '{"apiUrl":"https://example.com"}' })).toThrow(
      /sandboxConnection/,
    );
  });
});

describe('policy pack loader', () => {
  const pack = loadPolicyPack();
  // Scratch folders live under infra/cdk.out, which git ignores.
  const scratch = fileURLToPath(new URL('../cdk.out/test/', import.meta.url));
  mkdirSync(scratch, { recursive: true });

  it('loads the baseline and the permits of the freight pack and nothing else', () => {
    expect(pack.policies.length).toBeGreaterThan(0);
    expect(new Set(pack.policies.map((policy) => policy.kind))).toEqual(new Set(['baseline', 'permit']));
    expect(pack.policies.some((policy) => policy.id.startsWith('variant_'))).toBe(false);
    expect(pack.policies.some((policy) => policy.id.startsWith('ceiling_'))).toBe(false);
  });

  it('keeps the gateway placeholder and drops the comment lines', () => {
    for (const policy of pack.policies) {
      expect(policy.statement).toContain('{{gatewayArn}}');
      expect(policy.statement).not.toMatch(/^\s*\/\//m);
      expect(policy.statement).toMatch(/^(permit|forbid)/);
    }
  });

  it('knows which targets a policy names, so a gateway without the target skips it', () => {
    const slack = pack.policies.find((policy) => policy.id === 'permit_slack_step');
    const lanes = pack.policies.find((policy) => policy.id === 'baseline_lane_required');
    if (slack === undefined || lanes === undefined)
      throw new Error('The freight pack changed its policy ids.');
    expect(slack.targets).toEqual(['slack']);
    expect(policyApplies(slack, new Set(['tms']))).toBe(false);
    expect(policyApplies(slack, new Set(['tms', 'slack']))).toBe(true);
    expect(lanes.targets).toEqual([]);
    expect(policyApplies(lanes, new Set())).toBe(true);
  });

  it('yields an empty pack for a folder without a manifest', () => {
    const empty = mkdtempSync(join(scratch, 'pack-'));
    expect(loadPolicyPack(empty).policies).toEqual([]);
  });

  it('refuses a placeholder it has no value for', () => {
    const dir = mkdtempSync(join(scratch, 'pack-'));
    writeFileSync(
      join(dir, 'pack.json'),
      JSON.stringify({
        name: 'x',
        version: '1',
        policies: [{ id: 'p', file: 'p.cedar', kind: 'permit', language: 'cedar' }],
      }),
    );
    writeFileSync(
      join(dir, 'p.cedar'),
      'permit (principal, action, resource == AgentCore::Gateway::"{{other}}");',
    );
    expect(() => loadPolicyPack(dir)).toThrow(/\{\{other\}\}/);
  });
});
