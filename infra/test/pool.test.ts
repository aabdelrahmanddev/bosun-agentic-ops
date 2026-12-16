import {
  CALL_RECORDING_FAILED_METRIC,
  ENVIRONMENTS,
  EXECUTOR_ENV,
  EXECUTOR_FUNCTION_TIMEOUT_SECONDS,
  ExecutorEnvSchema,
  kmsAliases,
  TAG_KEYS,
} from '@bosun/contracts';
import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import {
  placeholderStage,
  property,
  render,
  resourcesOfType,
  statements,
  statementsOfRole,
} from './helpers.ts';

describe('Pool stack', () => {
  const synth = placeholderStage('dev');
  const template = synth.template('Bosun-dev-Pool');
  const json = synth.json('Bosun-dev-Pool');

  it('keeps payloads and the audit trail in a bucket with Object Lock in compliance mode', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: 'bosun-dev-data-000000000000-us-east-1',
      ObjectLockEnabled: true,
      ObjectLockConfiguration: {
        ObjectLockEnabled: 'Enabled',
        Rule: { DefaultRetention: { Mode: 'COMPLIANCE', Days: 1 } },
      },
      VersioningConfiguration: { Status: 'Enabled' },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          Match.objectLike({ ServerSideEncryptionByDefault: Match.objectLike({ SSEAlgorithm: 'aws:kms' }) }),
        ],
      },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      LoggingConfiguration: Match.anyValue(),
    });
  });

  it('denies requests to its buckets that do not use TLS', () => {
    const policies = resourcesOfType(json, 'AWS::S3::BucketPolicy').map(([id]) => id);
    expect(policies).toHaveLength(2);
    for (const id of policies) {
      const denies = statements(json).filter(
        (statement) => statement.source === id && statement.effect === 'Deny',
      );
      expect(denies.some((deny) => deny.conditions.Bool?.['aws:SecureTransport'] === 'false')).toBe(true);
      expect(denies.some((deny) => deny.conditions.NumericLessThan?.['s3:TlsVersion'] === 1.2)).toBe(true);
    }
  });

  it('has a ledger and a step table per environment: on demand, recoverable, expiring, encrypted', () => {
    const tables = resourcesOfType(json, 'AWS::DynamoDB::Table');
    expect(tables.map(([, table]) => table.Properties?.TableName).sort()).toEqual([
      'bosun-dev-ledger-prod',
      'bosun-dev-ledger-test',
      'bosun-dev-steps-prod',
      'bosun-dev-steps-test',
    ]);
    for (const [, table] of tables) {
      expect(table.Properties).toMatchObject({
        BillingMode: 'PAY_PER_REQUEST',
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
        SSESpecification: { SSEEnabled: true, SSEType: 'KMS' },
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
      });
    }
  });

  it('has one step executor per environment: Node.js 24, ARM64, with the environment it parses', () => {
    // Every function of the stack is named, except the CDK's provider for the Transaction Search calls, which
    // runs only at deployment.
    const all = resourcesOfType(json, 'AWS::Lambda::Function');
    const functions = all.filter(([, fn]) => fn.Properties?.FunctionName !== undefined);
    expect(all.length - functions.length).toBe(1);
    expect(functions.map(([, fn]) => fn.Properties?.FunctionName).sort()).toEqual([
      'bosun-dev-executor-prod',
      'bosun-dev-executor-test',
    ]);
    const known = new Set<string>(Object.values(EXECUTOR_ENV));
    const required = Object.entries(ExecutorEnvSchema.shape)
      .filter(([, schema]) => !schema.safeParse(undefined).success)
      .map(([name]) => name)
      // Lambda sets AWS_REGION itself and refuses a function that tries to.
      .filter((name) => name !== EXECUTOR_ENV.AWS_REGION);
    for (const [, fn] of functions) {
      expect(fn.Properties).toMatchObject({ Runtime: 'nodejs24.x', Architectures: ['arm64'] });
      // The compiler sizes the longest step and every state time-out on this value; a function that ran
      // shorter or longer would cut steps off, or outlive the record tasks' states (D-038, D-040).
      expect(fn.Properties?.Timeout).toBe(EXECUTOR_FUNCTION_TIMEOUT_SECONDS);
      const variables = property<{ Variables: Record<string, unknown> }>(fn, 'Environment').Variables;
      expect(Object.keys(variables).filter((name) => !known.has(name))).toEqual([]);
      expect(required.filter((name) => !(name in variables))).toEqual([]);
      expect(variables[EXECUTOR_ENV.RUN_CONTEXT_KEY_ARN]).toBe(
        `arn:aws:kms:us-east-1:000000000000:${kmsAliases('dev').runContext}`,
      );
      expect(variables[EXECUTOR_ENV.RUN_EVENT_BUS_ARN]).toBe(
        'arn:aws:events:us-east-1:000000000000:event-bus/bosun-dev-run-events',
      );
    }
    template.resourceCountIs('AWS::Lambda::Alias', 2);
  });

  it('gives the executors no permission on tenant data of their own', () => {
    for (const environment of ENVIRONMENTS) {
      const own = statementsOfRole(json, `bosun-dev-executor-${environment}`);
      const dataActions = own.flatMap((statement) =>
        statement.actions.filter((action) => /^(s3|dynamodb|secretsmanager|ssm):/.test(action)),
      );
      expect(dataActions).toEqual([]);
      const assume = own.filter((statement) => statement.actions.includes('sts:AssumeRole'));
      expect(assume).toHaveLength(1);
      expect(assume[0]?.resources).toHaveLength(1);
      expect(assume[0]?.resources[0]).toContain('TenantSessionRole');
    }
  });

  it('lets a workflow role invoke the executor alias of its own environment and nothing else', () => {
    for (const environment of ENVIRONMENTS) {
      const own = statementsOfRole(json, `bosun-dev-workflow-${environment}`);
      expect(own).toHaveLength(1);
      expect(own[0]?.actions).toEqual(['lambda:InvokeFunction']);
      expect(own[0]?.resources).toEqual([
        `arn:aws:lambda:us-east-1:000000000000:function:bosun-dev-executor-${environment}:live`,
      ]);
    }
  });

  it('has a guardrail with content and prompt-attack filters and a published version', () => {
    const [[, guardrail] = []] = resourcesOfType(json, 'AWS::Bedrock::Guardrail');
    const filters = property<{
      FiltersConfig: { Type: string; InputStrength: string; OutputStrength: string }[];
    }>(guardrail, 'ContentPolicyConfig').FiltersConfig;
    expect(filters.map((filter) => filter.Type).sort()).toEqual([
      'HATE',
      'INSULTS',
      'MISCONDUCT',
      'PROMPT_ATTACK',
      'SEXUAL',
      'VIOLENCE',
    ]);
    expect(filters.find((filter) => filter.Type === 'PROMPT_ATTACK')).toMatchObject({
      InputStrength: 'HIGH',
      OutputStrength: 'NONE',
    });
    expect(guardrail?.Properties?.KmsKeyArn).toBeDefined();
    template.resourceCountIs('AWS::Bedrock::GuardrailVersion', 1);
  });

  it('has no application inference profile: those are per tenant environment, in the tenant stacks', () => {
    expect(resourcesOfType(json, 'AWS::Bedrock::ApplicationInferenceProfile')).toEqual([]);
  });

  it("lets the executor call the pinned models only through this account's profiles", () => {
    const systemProfiles = [
      'arn:aws:bedrock:us-east-1:000000000000:inference-profile/us.anthropic.claude-haiku-5-5',
      'arn:aws:bedrock:us-east-1:000000000000:inference-profile/us.anthropic.claude-sonnet-5-5',
    ];
    const ownProfiles = 'arn:aws:bedrock:us-east-1:000000000000:application-inference-profile/*';
    const invoke = statementsOfRole(json, 'bosun-dev-executor-test')
      .concat(statementsOfRole(json, 'bosun-dev-executor-prod'))
      .filter((statement) => statement.actions.some((action) => action.startsWith('bedrock:Invoke')));
    expect(invoke.length).toBeGreaterThan(0);
    for (const statement of invoke) {
      expect([...statement.actions].sort()).toEqual([
        'bedrock:InvokeModel',
        'bedrock:InvokeModelWithResponseStream',
      ]);
      const resources = statement.resources.map(render);
      if (resources.every((resource) => resource.includes(':foundation-model/'))) {
        // The models themselves, only when the call names one of the profiles.
        const through = [statement.conditions.ArnLike?.['bedrock:InferenceProfileArn'] ?? []]
          .flat()
          .map(render);
        expect(through.sort()).toEqual([...systemProfiles, ownProfiles].sort());
      } else {
        expect(resources.sort()).toEqual([...systemProfiles, ownProfiles].sort());
      }
    }
  });

  it('creates the tenant-session role and the three roles of the control plane under their contract names', () => {
    const names = resourcesOfType(json, 'AWS::IAM::Role').map(([, role]) => role.Properties?.RoleName);
    for (const name of [
      'bosun-dev-tenant-session',
      'bosun-dev-deployer',
      'bosun-dev-starter',
      'bosun-dev-reader',
    ]) {
      expect(names).toContain(name);
    }
  });

  it('lets only the control-plane task role assume the deployer, starter and reader roles', () => {
    for (const name of ['deployer', 'starter', 'reader']) {
      const [, role] =
        resourcesOfType(json, 'AWS::IAM::Role').find(
          ([, candidate]) => candidate.Properties?.RoleName === `bosun-dev-${name}`,
        ) ?? [];
      const trust = property<{
        Statement: { Condition: Record<string, Record<string, unknown>> }[];
      }>(role, 'AssumeRolePolicyDocument').Statement;
      for (const statement of trust) {
        expect(statement.Condition.ArnEquals?.['aws:PrincipalArn']).toBe(
          'arn:aws:iam::000000000000:role/bosun-dev-control-plane-task',
        );
      }
    }
  });

  it('alarms on executor errors, ledger throttles and interceptor errors', () => {
    const names = resourcesOfType(json, 'AWS::CloudWatch::Alarm').map(([, alarm]) =>
      String(alarm.Properties?.AlarmName),
    );
    for (const environment of ENVIRONMENTS) {
      expect(names).toContain(`bosun-dev-pool-executor-errors-${environment}`);
      expect(names).toContain(`bosun-dev-pool-ledger-throttles-${environment}`);
      for (const tenant of ['hanse', 'northwind', 'studio']) {
        expect(names).toContain(`bosun-dev-pool-interceptor-error-rate-${tenant}-${environment}`);
      }
    }
  });

  it('counts the calls the interceptors could not record and alarms when replays lose many of them', () => {
    template.hasResourceProperties('AWS::Logs::MetricFilter', {
      LogGroupName: Match.anyValue(),
      FilterPattern: `{ $.metric = "${CALL_RECORDING_FAILED_METRIC}" }`,
      MetricTransformations: [
        { MetricNamespace: 'Bosun/dev', MetricName: CALL_RECORDING_FAILED_METRIC, MetricValue: '1' },
      ],
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'bosun-dev-pool-call-recording-failures',
      Namespace: 'Bosun/dev',
      MetricName: CALL_RECORDING_FAILED_METRIC,
      Statistic: 'Sum',
      Period: 900,
      Threshold: 10,
      // The description and the threshold change together: the metric counts records, up to three per call.
      AlarmDescription: Match.stringLikeRegexp('ten call or answer records'),
      AlarmActions: Match.anyValue(),
    });
  });

  it('tags each table with its environment, which the session policy relies on by name', () => {
    for (const [, table] of resourcesOfType(json, 'AWS::DynamoDB::Table')) {
      const tags = Object.fromEntries(
        property<{ Key: string; Value: string }[]>(table, 'Tags').map((tag) => [tag.Key, tag.Value]),
      );
      expect(String(table.Properties?.TableName).endsWith(`-${tags[TAG_KEYS.environment]}`)).toBe(true);
    }
  });

  it('creates log groups for the executor, the interceptors and the agent hosts', () => {
    const names = resourcesOfType(json, 'AWS::Logs::LogGroup').map(
      ([, group]) => group.Properties?.LogGroupName,
    );
    expect(names.sort()).toEqual([
      '/bosun/dev/agent-host',
      '/bosun/dev/executor',
      '/bosun/dev/infra/transaction-search',
      '/bosun/dev/interceptor',
    ]);
  });

  it('turns on Transaction Search for the account and leaves it on when the stack is deleted', () => {
    const calls = resourcesOfType(json, 'Custom::AWS').map(([, resource]) => resource.Properties ?? {});
    const rendered = calls.map((properties) => JSON.stringify(properties));
    const policy = rendered.find((text) => text.includes('putResourcePolicy'));
    const destination = rendered.find((text) => text.includes('updateTraceSegmentDestination'));
    expect(policy).toContain('xray.amazonaws.com');
    expect(policy).toContain('aws:SourceAccount');
    expect(destination).toContain('CloudWatchLogs');
    // Another stage in the same account relies on it: deleting this stack must not turn it off.
    for (const properties of calls) expect(properties.Delete).toBeUndefined();
  });
});
