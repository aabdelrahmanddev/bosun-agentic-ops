import { describe, expect, it } from 'vitest';
import {
  AGENT_HOST_ENV,
  AgentHostEnvSchema,
  agentRuntimeName,
  auditObjectKey,
  bundleObjectKey,
  COMPONENT_ENV_SCHEMAS,
  cellIssuer,
  crossAccountRoleName,
  dataBucketName,
  durableCounterSortKey,
  EXECUTOR_ENV,
  ExecutorEnvSchema,
  gatewayName,
  InterceptorEnvSchema,
  kmsAliases,
  laneClientName,
  laneClientSecretName,
  ledgerEntrySortKey,
  ledgerPartitionKey,
  ledgerTableName,
  logGroupName,
  McpToolNameSchema,
  ModelProfilesJsonSchema,
  modelProfileArn,
  modelProfileName,
  PersonaSchema,
  payloadObjectPrefix,
  personaRoleName,
  policyEngineName,
  RunIdSchema,
  roleArn,
  runEventBusName,
  SandboxTmsEnvSchema,
  StageConfigSchema,
  stateMachineName,
  stepStoreTableName,
  TenantIdSchema,
  tenantParameterName,
  tenantSessionRoleName,
  WorkflowNameSchema,
} from '../src/index.ts';
import { clone, HASH_A, RUN_ID, stageConfig } from './fixtures.ts';

const hanse = TenantIdSchema.parse('hanse');
const runId = RunIdSchema.parse(RUN_ID);
const workflow = WorkflowNameSchema.parse('manifest-discrepancy');

describe('StageConfigSchema', () => {
  it('parses a dev stage that maps all three account roles to one account', () => {
    const config = StageConfigSchema.parse(stageConfig);

    expect(config.accounts.cell).toBe(config.accounts.pool);
    expect(config.tenants.map((tenant) => tenant.id)).toEqual(['hanse', 'northwind', 'studio']);
  });

  it.each([
    ['an unknown stage', (config: Record<string, unknown>) => (config.stage = 'prod'), 'stage'],
    ['a Region that is not one', (config: Record<string, unknown>) => (config.region = 'virginia'), 'region'],
    [
      'an account id that is too short',
      (config: Record<string, unknown>) =>
        (config.accounts = { cell: '1234', pool: '111122223333', sandbox: '111122223333' }),
      'accounts.cell',
    ],
    [
      'a model role without a fallback',
      (config: Record<string, unknown>) =>
        (config.models = { extract: { modelId: 'm' }, agent: stageConfig.models.agent }),
      'models.extract.fallbackModelId',
    ],
    [
      'a budget with a fraction',
      (config: Record<string, unknown>) =>
        (config.budget = { monthlyUsd: 99.5, actualAlertPct: [60], forecastAlertPct: [] }),
      'budget.monthlyUsd',
    ],
    [
      'an owner that is not an e-mail address',
      (config: Record<string, unknown>) => (config.ownerEmail = 'owner'),
      'ownerEmail',
    ],
    ['an unknown key', (config: Record<string, unknown>) => (config.modelId = 'm'), ''],
  ])('rejects %s and points at it', (_name, change, path) => {
    const config: Record<string, unknown> = clone(stageConfig);
    change(config);

    const result = StageConfigSchema.safeParse(config);

    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toContain(path);
  });
});

describe('resource names', () => {
  it('builds the names of a tenant slice', () => {
    expect(gatewayName('dev', hanse, 'test')).toBe('bosun-dev-hanse-test');
    expect(policyEngineName('dev', hanse, 'test')).toBe('bosun_dev_hanse_test');
    expect(agentRuntimeName('demo', hanse, 'prod')).toBe('bosun_demo_hanse_prod_host');
    expect(stateMachineName('dev', hanse, 'test', workflow)).toBe(
      'bosun-dev-hanse-test-manifest-discrepancy',
    );
    expect(personaRoleName('dev', hanse, PersonaSchema.parse('svc-ocean-import'))).toBe(
      'bosun-dev-hanse-persona-svc-ocean-import',
    );
    expect(laneClientName('dev', hanse, 'test', 'approved')).toBe('bosun-dev-hanse-test-approved');
    expect(laneClientSecretName('dev', hanse, 'test', 'step')).toBe('bosun/dev/hanse/test/lane/step');
    expect(tenantParameterName('dev', hanse, 'prod', 'gateway-url')).toBe(
      '/bosun/dev/tenants/hanse/prod/gateway-url',
    );
  });

  it('builds the names shared by a pool account and by the cell', () => {
    expect(ledgerTableName('dev', 'test')).toBe('bosun-dev-ledger-test');
    expect(stepStoreTableName('dev', 'prod')).toBe('bosun-dev-steps-prod');
    expect(dataBucketName('dev', '111122223333', 'us-east-1')).toBe('bosun-dev-data-111122223333-us-east-1');
    expect(runEventBusName('demo')).toBe('bosun-demo-run-events');
    expect(logGroupName('dev', 'interceptor')).toBe('/bosun/dev/interceptor');
    expect(kmsAliases('dev')).toEqual({
      runContext: 'alias/bosun-dev-run-context',
      approval: 'alias/bosun-dev-approval',
      manifest: 'alias/bosun-dev-manifest',
      poolData: 'alias/bosun-dev-pool-data',
    });
    expect(roleArn('111122223333', crossAccountRoleName('dev', 'deployer'))).toBe(
      'arn:aws:iam::111122223333:role/bosun-dev-deployer',
    );
    expect(tenantSessionRoleName('dev')).toBe('bosun-dev-tenant-session');
    expect(cellIssuer('demo')).toBe('bosun-demo');
  });

  it('turns hyphens into underscores where AgentCore names do not allow them', () => {
    const tenant = TenantIdSchema.parse('baltic-timber');

    expect(policyEngineName('dev', tenant, 'test')).toBe('bosun_dev_baltic_timber_test');
    expect(gatewayName('dev', tenant, 'test')).toBe('bosun-dev-baltic-timber-test');
  });

  it('starts every object key and ledger key with the tenant, which IAM compares with the session tag', () => {
    expect(payloadObjectPrefix(hanse, 'test', runId)).toBe(`hanse/test/payloads/${RUN_ID}/`);
    expect(auditObjectKey(hanse, 'test', runId, 12)).toBe(`hanse/test/audit/${RUN_ID}/00000012.json`);
    expect(bundleObjectKey(hanse, HASH_A)).toBe(`hanse/bundles/${HASH_A}.json`);
    expect(ledgerPartitionKey(hanse, 'prod')).toBe('hanse#prod');
    expect(ledgerEntrySortKey('biz:3f2a')).toBe('IDEM#biz:3f2a');
    expect(durableCounterSortKey(runId, McpToolNameSchema.parse('tms___postCharge'))).toBe(
      `CTR#${RUN_ID}#tms___postCharge`,
    );
  });

  it('lists audit keys in chain order', () => {
    const keys = [10, 9, 100].map((index) => auditObjectKey(hanse, 'test', runId, index));

    expect([...keys].sort()).toEqual([keys[1], keys[0], keys[2]]);
  });

  it('stays inside AWS name limits for the longest ids the schemas accept', () => {
    const tenant = TenantIdSchema.parse('t'.repeat(20));
    const longWorkflow = WorkflowNameSchema.parse('w'.repeat(40));
    const persona = PersonaSchema.parse('p'.repeat(24));

    expect(stateMachineName('demo', tenant, 'prod', longWorkflow).length).toBeLessThanOrEqual(80);
    expect(personaRoleName('demo', tenant, persona).length).toBeLessThanOrEqual(64);
    expect(agentRuntimeName('demo', tenant, 'prod').length).toBeLessThanOrEqual(48);
    expect(policyEngineName('demo', tenant, 'prod').length).toBeLessThanOrEqual(48);
    expect(dataBucketName('demo', '111122223333', 'ap-southeast-2').length).toBeLessThanOrEqual(63);
    expect(TenantIdSchema.safeParse('t'.repeat(21)).success).toBe(false);
    expect(WorkflowNameSchema.safeParse('w'.repeat(41)).success).toBe(false);
  });
});

describe('application inference profiles', () => {
  // The CloudFormation pattern of an inference profile name (UNVERIFIED on an AWS page, 2026-12-13).
  const PROFILE_NAME = /^([0-9a-zA-Z][ _-]?)+$/;
  const SONNET = 'us.anthropic.claude-sonnet-5-5';
  const HAIKU = 'us.anthropic.claude-haiku-5-5';

  it('names a profile after the stage, tenant, environment and model, in the profile alphabet', () => {
    expect(modelProfileName('dev', hanse, 'test', HAIKU)).toBe(
      'bosun-dev-hanse-test-us-anthropic-claude-haiku-5-5',
    );
    expect(modelProfileName('dev', hanse, 'prod', 'anthropic.claude-x-v1:0')).toBe(
      'bosun-dev-hanse-prod-anthropic-claude-x-v1-0',
    );
  });

  it('stays within 64 characters and unique per model for the longest tenant id', () => {
    const tenant = TenantIdSchema.parse('t'.repeat(20));
    const names = [SONNET, HAIKU, `${SONNET}-v2:0`, `${SONNET}-v3:0`].map((model) =>
      modelProfileName('demo', tenant, 'prod', model),
    );
    for (const name of names) {
      expect(name.length).toBeLessThanOrEqual(64);
      expect(name).toMatch(PROFILE_NAME);
      expect(name.startsWith(`bosun-demo-${tenant}-prod-us-anthropic-`)).toBe(true);
    }
    expect(new Set(names).size).toBe(names.length);
    // Stable: the same model always gets the same name.
    expect(modelProfileName('demo', tenant, 'prod', SONNET)).toBe(names[0]);
  });

  it('parses the model id to profile map and refuses anything else', () => {
    const arn = 'arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/a1b2c3d4e5f6';
    const map = ModelProfilesJsonSchema.parse(JSON.stringify({ [HAIKU]: arn }));
    expect(modelProfileArn(map, HAIKU)).toBe(arn);
    expect(modelProfileArn(map, SONNET)).toBeUndefined();
    expect(modelProfileArn(map, 'constructor')).toBeUndefined();
    for (const wrong of [
      'not json',
      '{}',
      JSON.stringify({ [HAIKU]: `arn:aws:bedrock:us-east-1:111122223333:inference-profile/${HAIKU}` }),
      JSON.stringify({ [HAIKU]: 'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-haiku-5-5' }),
    ]) {
      expect(ModelProfilesJsonSchema.safeParse(wrong).success, wrong).toBe(false);
    }
  });

  it('is published per tenant environment and handed to the agent host', () => {
    expect(tenantParameterName('dev', hanse, 'test', 'model-profiles')).toBe(
      '/bosun/dev/tenants/hanse/test/model-profiles',
    );
    expect(AGENT_HOST_ENV.MODEL_PROFILES).toBe('MODEL_PROFILES');
    expect(AgentHostEnvSchema.shape.MODEL_PROFILES.safeParse(undefined).success).toBe(false);
  });
});

describe('component environments', () => {
  const executorEnv = {
    BOSUN_STAGE: 'dev',
    AWS_REGION: 'us-east-1',
    BOSUN_ENVIRONMENT: 'test',
    LEDGER_TABLE: ledgerTableName('dev', 'test'),
    STEP_TABLE: stepStoreTableName('dev', 'test'),
    DATA_BUCKET: dataBucketName('dev', '111122223333', 'us-east-1'),
    TENANT_SESSION_ROLE_ARN: roleArn('111122223333', tenantSessionRoleName('dev')),
    RUN_CONTEXT_KEY_ARN: 'arn:aws:kms:us-east-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab',
    RUN_CONTEXT_ISSUER: cellIssuer('dev'),
    RUN_EVENT_BUS_ARN: 'arn:aws:events:us-east-1:111122223333:event-bus/bosun-dev-run-events',
    APPROVAL_REQUEST_QUEUE_URL:
      'https://sqs.us-east-1.amazonaws.com/111122223333/bosun-dev-approval-requests',
    BOSUN_MODEL_PRICES: '{"models":{},"toolCallMicroUsd":30}',
    GUARDRAIL_ID: 'gr1234567890',
    GUARDRAIL_VERSION: '1',
  };

  it('parses the executor environment and defaults the log level', () => {
    const env = ExecutorEnvSchema.parse(executorEnv);

    expect(env.LOG_LEVEL).toBe('info');
    expect(env.BOSUN_ENVIRONMENT).toBe('test');
  });

  it('names the missing variable', () => {
    const { LEDGER_TABLE: _removed, ...rest } = executorEnv;
    const result = ExecutorEnvSchema.safeParse(rest);

    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toEqual(['LEDGER_TABLE']);
  });

  it('exposes the variable names as constants', () => {
    expect(EXECUTOR_ENV.LEDGER_TABLE).toBe('LEDGER_TABLE');
    expect(Object.keys(EXECUTOR_ENV).sort()).toEqual([...Object.keys(executorEnv), 'LOG_LEVEL'].sort());
  });

  it('requires the interceptor to be told its tenant and environment by the deployer', () => {
    const result = InterceptorEnvSchema.safeParse({ BOSUN_STAGE: 'dev', AWS_REGION: 'us-east-1' });
    const missing = result.error?.issues.map((issue) => issue.path.join('.'));

    expect(missing).toContain('BOSUN_TENANT_ID');
    expect(missing).toContain('BOSUN_ENVIRONMENT');
    expect(missing).toContain('RUN_CONTEXT_PUBLIC_KEY');
  });

  it('parses the sandbox TMS environment', () => {
    const env = SandboxTmsEnvSchema.parse({
      TMS_DB_CLUSTER_ARN: 'arn:aws:rds:us-east-1:111122223333:cluster:bosun-dev-tms',
      TMS_DB_SECRET_ARN: 'arn:aws:secretsmanager:us-east-1:111122223333:secret:bosun-dev-tms-AbCdEf',
      TMS_DB_NAME: 'tms',
    });

    expect(env.TMS_DB_NAME).toBe('tms');
  });

  it('has an environment schema for every component, and none of them holds a secret value', () => {
    for (const schema of Object.values(COMPONENT_ENV_SCHEMAS)) {
      const names = Object.keys(schema.shape);

      expect(names.length).toBeGreaterThan(0);
      expect(names.filter((name) => /PASSWORD|CLIENT_SECRET$|TOKEN$|PRIVATE/.test(name))).toEqual([]);
    }
  });
});
