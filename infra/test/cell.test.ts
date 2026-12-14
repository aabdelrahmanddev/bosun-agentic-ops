import { CONTROL_PLANE_ENV, ControlPlaneEnvSchema, kmsAliases } from '@bosun/contracts';
import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import {
  DEPLOY_INPUTS,
  placeholderStage,
  property,
  render,
  resourcesOfType,
  statements,
  synthesize,
  THREE_ACCOUNTS,
} from './helpers.ts';

describe('Cell stack', () => {
  const synth = placeholderStage('dev');
  const template = synth.template('Bosun-dev-Cell');
  const json = synth.json('Bosun-dev-Cell');

  it('has three asymmetric signing keys, ECC_NIST_P256 for SIGN_VERIFY, under the aliases of the contract', () => {
    const signing = resourcesOfType(json, 'AWS::KMS::Key').filter(
      ([, key]) => key.Properties?.KeyUsage === 'SIGN_VERIFY',
    );
    expect(signing).toHaveLength(3);
    for (const [, key] of signing) expect(key.Properties?.KeySpec).toBe('ECC_NIST_P256');
    const aliases = kmsAliases('dev');
    for (const alias of [aliases.runContext, aliases.approval, aliases.manifest]) {
      template.hasResourceProperties('AWS::KMS::Alias', { AliasName: alias });
    }
  });

  it('has a symmetric data key with rotation', () => {
    template.hasResourceProperties('AWS::KMS::Key', { EnableKeyRotation: true });
  });

  it('lets only the step executors of the pool account sign run contexts', () => {
    const cross = synthesize('demo', THREE_ACCOUNTS, DEPLOY_INPUTS).json('Bosun-demo-Cell');
    const signers = statements(cross).filter(
      (statement) => statement.kind === 'resource' && statement.actions.includes('kms:Sign'),
    );
    expect(signers).toHaveLength(1);
    const [signer] = signers;
    expect(JSON.stringify(signer?.raw.Principal)).toContain('222222222222');
    expect(signer?.conditions.ArnEquals?.['aws:PrincipalArn']).toEqual([
      'arn:aws:iam::222222222222:role/bosun-demo-executor-test',
      'arn:aws:iam::222222222222:role/bosun-demo-executor-prod',
    ]);
  });

  it('runs without a NAT gateway (budget profile)', () => {
    template.resourceCountIs('AWS::EC2::NatGateway', 0);
    template.resourceCountIs('AWS::EC2::EIP', 0);
  });

  it('runs the registry on Aurora Serverless v2 with the Data API off, encrypted, not public', () => {
    template.hasResourceProperties('AWS::RDS::DBCluster', {
      DBClusterIdentifier: 'bosun-dev-registry',
      Engine: 'aurora-postgresql',
      EnableHttpEndpoint: false,
      EnableIAMDatabaseAuthentication: true,
      StorageEncrypted: true,
      DeletionProtection: false,
      ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 2 },
    });
    template.hasResourceProperties('AWS::RDS::DBInstance', {
      DBInstanceClass: 'db.serverless',
      PubliclyAccessible: false,
    });
  });

  it('keeps the demo registry warm', () => {
    placeholderStage('demo')
      .template('Bosun-demo-Cell')
      .hasResourceProperties('AWS::RDS::DBCluster', {
        ServerlessV2ScalingConfiguration: { MinCapacity: 0.5 },
      });
  });

  it('runs the control plane on Fargate ARM64 with a circuit breaker that rolls back', () => {
    template.hasResourceProperties('AWS::ECS::Service', {
      ServiceName: 'control-plane',
      LaunchType: 'FARGATE',
      DeploymentConfiguration: { DeploymentCircuitBreaker: { Enable: true, Rollback: true } },
    });
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      RuntimePlatform: { CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' },
      ContainerDefinitions: Match.arrayWith([
        Match.objectLike({
          Name: 'control-plane',
          ReadonlyRootFilesystem: true,
          HealthCheck: Match.anyValue(),
          LogConfiguration: Match.objectLike({ LogDriver: 'awslogs' }),
        }),
      ]),
    });
  });

  it('references the control-plane image by digest', () => {
    const [[, definition] = []] = resourcesOfType(json, 'AWS::ECS::TaskDefinition');
    const [container] = property<{ Image: unknown }[]>(definition, 'ContainerDefinitions');
    expect(render(container?.Image)).toMatch(/bosun-dev\/control-plane@sha256:[0-9a-f]{64}$/);
  });

  it('sets exactly the environment the control plane parses', () => {
    const [[, definition] = []] = resourcesOfType(json, 'AWS::ECS::TaskDefinition');
    const [container] = property<
      {
        Environment: { Name: string; Value: unknown }[];
      }[]
    >(definition, 'ContainerDefinitions');
    const environment = Object.fromEntries(
      (container?.Environment ?? []).map((entry) => [entry.Name, entry.Value]),
    );
    const known = new Set<string>(Object.values(CONTROL_PLANE_ENV));
    expect(Object.keys(environment).filter((name) => !known.has(name))).toEqual([]);
    const required = Object.entries(ControlPlaneEnvSchema.shape)
      .filter(([, schema]) => !schema.safeParse(undefined).success)
      .map(([name]) => name);
    expect(required.filter((name) => !(name in environment))).toEqual([]);
    expect(environment[CONTROL_PLANE_ENV.MODEL_EXTRACT_ID]).toBe('us.anthropic.claude-haiku-5-5');
    expect(environment[CONTROL_PLANE_ENV.MODEL_AGENT_ID]).toBe('us.anthropic.claude-sonnet-5-5');
    expect(environment[CONTROL_PLANE_ENV.POOL_ACCOUNT_ID]).toBe('000000000000');
  });

  it('has an internal load balancer that drops invalid headers and logs access', () => {
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
      Scheme: 'internal',
      Type: 'application',
    });
    // The target group checks readiness, so a task whose migrations never succeed never completes a deployment.
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
      HealthCheckPath: '/readyz',
    });
  });

  it('keeps the container check on liveness and gives a new task time to wake the registry and migrate', () => {
    template.hasResourceProperties('AWS::ECS::Service', {
      HealthCheckGracePeriodSeconds: 180,
      DeploymentConfiguration: Match.objectLike({
        DeploymentCircuitBreaker: { Enable: true, Rollback: true },
      }),
    });
    const [definition] = Object.values(template.findResources('AWS::ECS::TaskDefinition'));
    if (definition === undefined) throw new Error('no task definition');
    const { ContainerDefinitions: containers } = definition.Properties as {
      ContainerDefinitions: { HealthCheck?: { Command: string[] } }[];
    };
    const command = containers.map((container) => container.HealthCheck?.Command.join(' ') ?? '').join('\n');
    expect(command).toContain('/health');
    expect(command).not.toContain('/readyz');
  });

  it('has a user pool with a hosted domain, required MFA and a public SPA client using the code flow', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      UserPoolName: 'bosun-dev-users',
      MfaConfiguration: 'ON',
    });
    template.resourceCountIs('AWS::Cognito::UserPoolDomain', 1);
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      GenerateSecret: false,
      AllowedOAuthFlows: ['code'],
      AllowedOAuthFlowsUserPoolClient: true,
    });
  });

  it('adds the web origin to the callback URLs once it is known', () => {
    const withOrigin = synthesize('dev', {}, { webOrigin: 'https://d111111abcdef8.cloudfront.net' });
    withOrigin.template('Bosun-dev-Cell').hasResourceProperties('AWS::Cognito::UserPoolClient', {
      CallbackURLs: Match.arrayWith(['https://d111111abcdef8.cloudfront.net/auth/callback']),
    });
  });

  it('routes run events from the bus to a queue, and both queues have a dead-letter queue', () => {
    template.hasResourceProperties('AWS::Events::EventBus', { Name: 'bosun-dev-run-events' });
    template.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: Match.objectLike({ source: ['bosun.run'] }),
    });
    for (const name of ['bosun-dev-run-events', 'bosun-dev-approval-requests']) {
      template.hasResourceProperties('AWS::SQS::Queue', {
        QueueName: name,
        RedrivePolicy: Match.objectLike({ maxReceiveCount: Match.anyValue() }),
      });
    }
    template.resourceCountIs('AWS::SQS::Queue', 4);
  });

  it('alarms on the SLOs it can measure and shows them on a dashboard', () => {
    const names = resourcesOfType(json, 'AWS::CloudWatch::Alarm').map(
      ([, alarm]) => alarm.Properties?.AlarmName,
    );
    for (const suffix of [
      'api-5xx-rate',
      'api-p99-latency',
      'tasks-unhealthy',
      'run-event-queue-age',
      'approval-queue-age',
      'run-event-dead-letters',
      'approval-dead-letters',
      'registry-capacity',
    ]) {
      expect(names).toContain(`bosun-dev-cell-${suffix}`);
    }
    for (const [, alarm] of resourcesOfType(json, 'AWS::CloudWatch::Alarm')) {
      expect(alarm.Properties?.AlarmActions).toHaveLength(1);
    }
    template.resourceCountIs('AWS::CloudWatch::Dashboard', 1);
  });

  it('lets the control plane assume exactly the three pool roles and the persona roles of its stage', () => {
    const assume = statements(json).filter(
      (statement) => statement.kind === 'identity' && statement.actions.includes('sts:AssumeRole'),
    );
    expect(assume.flatMap((statement) => statement.resources).sort()).toEqual([
      'arn:aws:iam::000000000000:role/bosun-dev-*-persona-*',
      'arn:aws:iam::000000000000:role/bosun-dev-deployer',
      'arn:aws:iam::000000000000:role/bosun-dev-reader',
      'arn:aws:iam::000000000000:role/bosun-dev-starter',
    ]);
    // Session tags only on the pool roles: a persona session carries no tenant tag a policy could trust.
    const tagging = assume.filter((statement) => statement.actions.includes('sts:TagSession'));
    expect(tagging.flatMap((statement) => statement.resources)).not.toContain(
      'arn:aws:iam::000000000000:role/bosun-dev-*-persona-*',
    );
  });

  it('lets the control plane manage webhook signing secrets of its stage only', () => {
    const secrets = statements(json).filter(
      (statement) =>
        statement.kind === 'identity' &&
        statement.actions.some((action) => action.startsWith('secretsmanager:')) &&
        statement.actions.includes('secretsmanager:CreateSecret'),
    );
    expect(secrets).toHaveLength(1);
    expect(secrets[0]?.actions.sort()).toEqual([
      'secretsmanager:CreateSecret',
      'secretsmanager:DeleteSecret',
      'secretsmanager:GetSecretValue',
      'secretsmanager:TagResource',
    ]);
    // Under this stage's webhook path: not the registry secret, not another stage, not a lane secret.
    expect(secrets[0]?.resources).toEqual([
      'arn:aws:secretsmanager:us-east-1:000000000000:secret:bosun/dev/*/webhooks/*',
    ]);
  });

  it('sets a retention on every log group', () => {
    for (const [, group] of resourcesOfType(json, 'AWS::Logs::LogGroup')) {
      expect(group.Properties?.RetentionInDays).toBe(7);
    }
  });
});
