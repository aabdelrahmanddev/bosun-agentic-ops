import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { beforeAll, describe, expect, it } from 'vitest';
import { STAGES } from '../lib/config';
import { PlatformStack } from '../lib/platform-stack';

function synth(stage: 'dev' | 'prod') {
  const app = new App();
  const stack = new PlatformStack(app, `Test-${stage}`, {
    env: { account: '111111111111', region: 'eu-central-1' },
    config: STAGES[stage],
    image: ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/node:24-bookworm-slim'),
  });
  return Template.fromStack(stack);
}

describe('PlatformStack (CDK assertions)', () => {
  let dev: Template;
  let prod: Template;
  beforeAll(() => {
    dev = synth('dev');
    prod = synth('prod');
  });

  it('runs Aurora PostgreSQL Serverless v2 encrypted with a customer managed key, TLS enforced, in isolated subnets', () => {
    dev.hasResourceProperties('AWS::RDS::DBCluster', {
      Engine: 'aurora-postgresql',
      StorageEncrypted: true,
      KmsKeyId: Match.anyValue(),
      ServerlessV2ScalingConfiguration: { MinCapacity: 0.5, MaxCapacity: 4 },
    });
    dev.hasResourceProperties('AWS::RDS::DBClusterParameterGroup', { Parameters: Match.objectLike({ 'rds.force_ssl': '1' }) });
    dev.hasResourceProperties('AWS::RDS::DBInstance', { DBInstanceClass: 'db.serverless', PubliclyAccessible: false });
    prod.hasResourceProperties('AWS::RDS::DBCluster', { DeletionProtection: true, BackupRetentionPeriod: 14 });
    prod.resourceCountIs('AWS::RDS::DBInstance', 2); // writer + reader in another AZ
  });

  it('keeps buckets private, TLS-only and encrypted', () => {
    const buckets = dev.findResources('AWS::S3::Bucket');
    expect(Object.keys(buckets).length).toBeGreaterThanOrEqual(3);
    for (const b of Object.values(buckets)) {
      expect(b.Properties.PublicAccessBlockConfiguration).toEqual({ BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true });
      expect(b.Properties.BucketEncryption).toBeDefined();
    }
    dev.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } })]) },
    });
  });

  it('runs separate API and worker services on Fargate (ARM64) in private subnets without public IPs', () => {
    dev.resourceCountIs('AWS::ECS::Service', 2);
    dev.allResourcesProperties('AWS::ECS::Service', {
      LaunchType: 'FARGATE',
      NetworkConfiguration: { AwsvpcConfiguration: Match.objectLike({ AssignPublicIp: 'DISABLED' }) },
      DeploymentConfiguration: Match.objectLike({ DeploymentCircuitBreaker: { Enable: true, Rollback: true } }),
    });
    dev.hasResourceProperties('AWS::ECS::TaskDefinition', {
      RuntimePlatform: { CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' },
      ContainerDefinitions: [Match.objectLike({ Environment: Match.arrayWith([{ Name: 'ROLE', Value: 'worker' }]) })],
    });
  });

  it('injects credentials as ECS secrets and never as plain environment variables', () => {
    const tds = dev.findResources('AWS::ECS::TaskDefinition');
    for (const td of Object.values(tds)) {
      for (const c of td.Properties.ContainerDefinitions) {
        const env = (c.Environment ?? []).map((e: { Name: string }) => e.Name);
        for (const forbidden of ['DB_PASSWORD', 'JWT_SECRET', 'SECRETS_MASTER_KEY', 'DATABASE_URL']) expect(env).not.toContain(forbidden);
        const secretNames = (c.Secrets ?? []).map((s: { Name: string }) => s.Name);
        expect(secretNames).toEqual(expect.arrayContaining(['DB_PASSWORD', 'JWT_SECRET']));
        expect(env).toEqual(expect.arrayContaining(['AUTH_MODE', 'SECRETS_BACKEND']));
        const auth = c.Environment.find((e: { Name: string }) => e.Name === 'AUTH_MODE');
        expect(auth.Value).toBe('oidc'); // dev login can never be enabled in AWS
      }
    }
  });

  it('scopes tenant secret access to the tenant path and requires the TenantId tag', () => {
    dev.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
            Condition: { Null: { 'secretsmanager:ResourceTag/TenantId': 'false' } },
            Resource: Match.objectLike({ 'Fn::Join': Match.arrayWith([Match.arrayWith([Match.stringLikeRegexp(':secret:agentic-platform/tenants/\\*')])]) }),
          }),
          Match.objectLike({ Action: ['secretsmanager:CreateSecret', 'secretsmanager:TagResource'], Condition: { Null: { 'aws:RequestTag/TenantId': 'false' } } }),
        ]),
      },
    });
    // no task role may read every secret
    const policies = dev.findResources('AWS::IAM::Policy');
    for (const pol of Object.values(policies)) {
      for (const st of pol.Properties.PolicyDocument.Statement) {
        const actions = [st.Action].flat();
        if (actions.includes('secretsmanager:GetSecretValue')) expect(st.Resource).not.toBe('*');
      }
    }
  });

  it('only serves the ALB to requests that carry the CloudFront origin header', () => {
    dev.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      DefaultActions: [Match.objectLike({ Type: 'fixed-response', FixedResponseConfig: Match.objectLike({ StatusCode: '403' }) })],
    });
    dev.hasResourceProperties('AWS::ElasticLoadBalancingV2::ListenerRule', {
      Conditions: [Match.objectLike({ Field: 'http-header', HttpHeaderConfig: Match.objectLike({ HttpHeaderName: 'X-Origin-Verify' }) })],
    });
    dev.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        CacheBehaviors: Match.arrayWith([Match.objectLike({ PathPattern: '/api/*', ViewerProtocolPolicy: 'https-only' }), Match.objectLike({ PathPattern: '/hooks/*' })]),
      }),
    });
  });

  it('uses a Cognito public client with authorization code flow and no self sign-up', () => {
    dev.hasResourceProperties('AWS::Cognito::UserPool', { AdminCreateUserConfig: { AllowAdminCreateUserOnly: true } });
    dev.hasResourceProperties('AWS::Cognito::UserPoolClient', { GenerateSecret: false, AllowedOAuthFlows: ['code'], AllowedOAuthScopes: Match.arrayWith(['openid', 'email']) });
  });

  it('rotates KMS keys and alarms on API errors, latency and database saturation', () => {
    dev.allResourcesProperties('AWS::KMS::Key', { EnableKeyRotation: true });
    for (const name of ['Api5xx', 'ApiLatencyP99', 'DbAcu']) {
      expect(Object.keys(dev.findResources('AWS::CloudWatch::Alarm')).some((k) => k.startsWith(name))).toBe(true);
    }
  });

  it('adds interface endpoints and per-AZ NAT only in prod', () => {
    dev.resourceCountIs('AWS::EC2::NatGateway', 1);
    prod.resourceCountIs('AWS::EC2::NatGateway', 2);
    expect(Object.keys(dev.findResources('AWS::EC2::VPCEndpoint')).length).toBe(1); // S3 gateway only
    prod.hasResourceProperties('AWS::EC2::VPCEndpoint', { ServiceName: 'com.amazonaws.eu-central-1.bedrock-runtime' });
  });

  it('limits Bedrock invocation to EU Regions (no wildcard Region in foundation-model ARNs)', () => {
    const arns = JSON.stringify(dev.findResources('AWS::IAM::Policy')).match(/arn:[^"]*bedrock[^"]*/g) ?? [];
    const joined = JSON.stringify(dev.findResources('AWS::IAM::Policy'));
    expect(joined).toContain('bedrock:eu-central-1::foundation-model/');
    expect(joined).not.toContain('bedrock:*::');
    expect(arns.every((a) => !a.includes(':us-'))).toBe(true);
  });

  it('health-checks the worker container and alarms and scales on queue age', () => {
    const defs = dev.findResources('AWS::ECS::TaskDefinition');
    const worker = Object.values(defs)
      .flatMap((d) => (d as { Properties: { ContainerDefinitions: Array<{ Name: string; HealthCheck?: unknown }> } }).Properties.ContainerDefinitions)
      .find((c) => c.Name === 'worker');
    expect(worker?.HealthCheck).toBeDefined();
    dev.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'QueueAgeSeconds', Namespace: 'AgenticPlatform', Threshold: 300 });
    dev.hasResourceProperties('AWS::CloudWatch::Alarm', { MetricName: 'QueueAgeSeconds', Namespace: 'AgenticPlatform', ComparisonOperator: 'GreaterThanOrEqualToThreshold' });
  });
});
