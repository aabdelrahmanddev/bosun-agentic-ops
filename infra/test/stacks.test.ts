import { ENVIRONMENTS, PROJECT_TAG_VALUE, STAGES, TAG_KEYS, TenantIdSchema } from '@bosun/contracts';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { stackOrder } from '../lib/app.ts';
import { PLACEHOLDER_ACCOUNT, PLACEHOLDER_OWNER_EMAIL } from '../lib/config.ts';
import { executorRoleName } from '../lib/names.ts';
import {
  DEPLOY_INPUTS,
  placeholderStage,
  render,
  statements,
  synthesize,
  type TemplateJson,
  THREE_ACCOUNTS,
} from './helpers.ts';

const TENANTS = ['hanse', 'northwind', 'studio'];

/** Resource types that must carry the stage tags, with the property that holds them. */
const TAGGED_TYPES: Record<string, string> = {
  'AWS::S3::Bucket': 'Tags',
  'AWS::IAM::Role': 'Tags',
  'AWS::Lambda::Function': 'Tags',
  'AWS::DynamoDB::Table': 'Tags',
  'AWS::KMS::Key': 'Tags',
  'AWS::SQS::Queue': 'Tags',
  'AWS::SNS::Topic': 'Tags',
  'AWS::RDS::DBCluster': 'Tags',
  'AWS::ECS::Service': 'Tags',
  'AWS::ECS::Cluster': 'Tags',
  'AWS::ECR::Repository': 'Tags',
  'AWS::EC2::VPC': 'Tags',
  'AWS::Logs::LogGroup': 'Tags',
  'AWS::SecretsManager::Secret': 'Tags',
  'AWS::SSM::Parameter': 'Tags',
  'AWS::Cognito::UserPool': 'UserPoolTags',
  'AWS::CloudFront::Distribution': 'Tags',
  'AWS::ElasticLoadBalancingV2::LoadBalancer': 'Tags',
  'AWS::CodeBuild::Project': 'Tags',
  'AWS::Budgets::Budget': 'ResourceTags',
  'AWS::Bedrock::Guardrail': 'Tags',
  'AWS::Bedrock::ApplicationInferenceProfile': 'Tags',
  'AWS::BedrockAgentCore::Gateway': 'Tags',
  'AWS::BedrockAgentCore::Runtime': 'Tags',
  'AWS::BedrockAgentCore::RuntimeEndpoint': 'Tags',
  'AWS::BedrockAgentCore::PolicyEngine': 'Tags',
  'AWS::BedrockAgentCore::OAuth2CredentialProvider': 'Tags',
  'AWS::ApiGatewayV2::Api': 'Tags',
};

function tagsOf(value: unknown): Record<string, unknown> {
  if (Array.isArray(value)) {
    return Object.fromEntries(
      (value as { Key: string; Value: unknown }[]).map((tag) => [tag.Key, tag.Value]),
    );
  }
  return (value ?? {}) as Record<string, unknown>;
}

/**
 * The names of the roles a policy is attached to (an inline policy of a role is the role itself); nothing for a
 * role without a literal name, so such a policy never counts as one of a named role.
 */
function rolesOf(template: TemplateJson, source: string): string[] {
  const holder = template.Resources[source];
  const refs =
    holder?.Type === 'AWS::IAM::Role'
      ? [`<Ref:${source}>`]
      : ([holder?.Properties?.Roles ?? []].flat() as unknown[]).map(render);
  if (refs.length === 0) return ['<none>'];
  return refs.map((ref) => {
    const role = template.Resources[ref.replace(/^<Ref:(.*)>$/, '$1')];
    const name = role?.Properties?.RoleName;
    return typeof name === 'string' ? name : `<unnamed:${ref}>`;
  });
}

/** Actions that have no resource type in IAM: AWS requires `Resource: "*"` for them. */
const NO_RESOURCE_LEVEL = [
  /^xray:(PutTraceSegments|PutTelemetryRecords|GetSamplingRules|GetSamplingTargets)$/,
  /^ecr:GetAuthorizationToken$/,
  /^cloudwatch:PutMetricData$/,
  /^states:SendTask(Success|Failure|Heartbeat)$/,
  // Turning on Transaction Search: the segment destination is a setting of the account and Region.
  /^xray:UpdateTraceSegmentDestination$/,
  // Delivery of VPC flow logs and of CodeBuild and ECS logs to CloudWatch Logs.
  /^logs:(CreateLogDelivery|GetLogDelivery|UpdateLogDelivery|DeleteLogDelivery|ListLogDeliveries|PutResourcePolicy|DescribeResourcePolicies|DescribeLogGroups)$/,
];

describe.each(STAGES)('stage %s', (stage) => {
  const synth = placeholderStage(stage);
  const ids = stackOrder(stage, TENANTS);

  it('has exactly the stacks of the work package, with their ids', () => {
    expect(synth.stacks.all.map((stack) => stack.stackName)).toEqual(ids);
    expect(ids).toEqual([
      `Bosun-${stage}-Guardrails`,
      `Bosun-${stage}-Build`,
      `Bosun-${stage}-Cell`,
      `Bosun-${stage}-Web`,
      `Bosun-${stage}-Pool`,
      `Bosun-${stage}-Sandbox`,
      `Bosun-${stage}-Tenant-hanse`,
      `Bosun-${stage}-Tenant-northwind`,
      `Bosun-${stage}-Tenant-studio`,
    ]);
  });

  it('marks a configuration without accounts as synth only', () => {
    expect(synth.loaded.synthOnly.length).toBeGreaterThan(0);
    expect(synth.loaded.config.accounts.cell).toBe(PLACEHOLDER_ACCOUNT);
    expect(synth.loaded.config.ownerEmail).toBe(PLACEHOLDER_OWNER_EMAIL);
  });

  describe.each(ids)('%s', (id) => {
    const template = synth.json(id);

    it('synthesises within the CloudFormation limits', () => {
      const resources = Object.keys(template.Resources);
      expect(resources.length).toBeGreaterThan(0);
      expect(resources.length).toBeLessThanOrEqual(500);
      expect(JSON.stringify(template).length).toBeLessThan(1_000_000);
    });

    it('tags every taggable resource with project, env and owner', () => {
      const untagged: string[] = [];
      for (const [logicalId, resource] of Object.entries(template.Resources)) {
        const property = TAGGED_TYPES[resource.Type];
        if (property === undefined) continue;
        const tags = tagsOf(resource.Properties?.[property]);
        const complete =
          tags[TAG_KEYS.project] === PROJECT_TAG_VALUE &&
          tags[TAG_KEYS.stage] === stage &&
          tags[TAG_KEYS.owner] === synth.loaded.config.ownerEmail;
        if (!complete) untagged.push(`${resource.Type} ${logicalId}`);
      }
      expect(untagged).toEqual([]);
    });

    it('has no statement with the action "*" and no identity policy with a whole service', () => {
      const offending = statements(template).flatMap((statement) =>
        statement.actions
          .filter(
            (action) => action === '*' || (statement.kind === 'identity' && /^[a-z0-9-]+:\*$/.test(action)),
          )
          .map((action) => `${statement.source}: ${action}`),
      );
      expect(offending).toEqual([]);
    });

    it('uses the resource "*" only for actions that have no resource type', () => {
      const offending = statements(template)
        .filter((statement) => statement.kind === 'identity' && statement.effect === 'Allow')
        .filter((statement) => statement.resources.includes('*'))
        .flatMap((statement) =>
          statement.actions
            .filter((action) => !NO_RESOURCE_LEVEL.some((allowed) => allowed.test(action)))
            .map((action) => `${statement.source}: ${action}`),
        );
      expect(offending).toEqual([]);
    });

    it('grants a Bedrock resource type as a whole only to the executors, for the profiles AWS names by ids', () => {
      const stack = synth.stacks.all.find((candidate) => candidate.stackName === id);
      const executors = ENVIRONMENTS.map((environment) => executorRoleName(stage, environment));
      // A Bedrock ARN whose resource id is only "*": every resource of that type in that account and Region.
      const wholeType = /^arn:aws:bedrock:[^:]*:[^:]*:[a-z-]+\/\*$/;
      const offending = statements(template)
        .filter((statement) => statement.kind === 'identity' && statement.effect === 'Allow')
        .flatMap((statement) =>
          statement.resources
            .filter((resource) => wholeType.test(resource))
            .filter(
              (resource) =>
                // The one exception: the pool's executors call each tenant environment's application
                // inference profile, whose ARN carries an id AWS generates; so they name the type, in the
                // stack's own account and Region, for the invoke actions only.
                !(
                  resource ===
                    `arn:aws:bedrock:${stack?.region}:${stack?.account}:application-inference-profile/*` &&
                  rolesOf(template, statement.source).every((role) => executors.includes(role)) &&
                  statement.actions.every((action) =>
                    ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'].includes(action),
                  )
                ),
            )
            .map((resource) => `${statement.source}: ${statement.actions.join(',')} on ${resource}`),
        );
      expect(offending).toEqual([]);
    });

    it('never grants access to an anonymous principal', () => {
      const open = statements(template)
        .filter((statement) => statement.effect === 'Allow' && statement.kind !== 'identity')
        .filter((statement) => {
          const principal = statement.raw.Principal;
          return principal === '*' || (principal as { AWS?: unknown } | undefined)?.AWS === '*';
        });
      expect(open.map((statement) => statement.source)).toEqual([]);
    });
  });
});

describe('three accounts', () => {
  const synth = synthesize('demo', THREE_ACCOUNTS, DEPLOY_INPUTS);

  it('is deployable as far as the configuration goes', () => {
    expect(synth.loaded.synthOnly).toEqual([]);
  });

  it('warns on each stack that holds a placeholder for a value of an earlier stack', () => {
    const { agentHostImageDigest: _missing, ...incomplete } = DEPLOY_INPUTS;
    const partial = synthesize('demo', THREE_ACCOUNTS, incomplete);
    const tenant = partial.stacks.tenants.get(TenantIdSchema.parse('hanse'));
    if (tenant === undefined) throw new Error('No tenant stack.');
    Annotations.fromStack(tenant).hasWarning('*', Match.stringLikeRegexp('agentHostImageDigest'));
    // With every value present nothing warns.
    const complete = synth.stacks.tenants.get(TenantIdSchema.parse('hanse'));
    if (complete === undefined) throw new Error('No tenant stack.');
    Annotations.fromStack(complete).hasNoWarning('*', Match.stringLikeRegexp('Context value'));
  }, 30_000);

  it('places each stack in the account of its role', () => {
    const accountOf = (name: string) =>
      synth.stacks.all.find((stack) => stack.stackName === `Bosun-demo-${name}`)?.account;
    expect(accountOf('Guardrails')).toBe('111111111111');
    expect(accountOf('Build')).toBe('111111111111');
    expect(accountOf('Cell')).toBe('111111111111');
    expect(accountOf('Web')).toBe('111111111111');
    expect(accountOf('Pool')).toBe('222222222222');
    expect(accountOf('Tenant-hanse')).toBe('222222222222');
    expect(accountOf('Sandbox')).toBe('333333333333');
  });

  it('synthesises every stack without a reference across an account boundary', () => {
    for (const stack of synth.stacks.all) {
      const text = JSON.stringify(synth.json(stack.stackName));
      const foreign = [...text.matchAll(/"Fn::GetStackOutput":\{"StackName":"(Bosun-demo-[A-Za-z-]+)"/g)]
        .map((match) => synth.stacks.all.find((other) => other.stackName === match[1]))
        .filter((other) => other !== undefined && other.account !== stack.account);
      expect(foreign.map((other) => other?.stackName)).toEqual([]);
      expect(text).not.toContain('Fn::ImportValue');
    }
  });

  it('lets the pool account pull the agent-host image and read the sandbox client secrets', () => {
    const build = JSON.stringify(synth.json('Bosun-demo-Build'));
    expect(build).toContain('arn:aws:iam::222222222222:root');
    const sandbox = synth.template('Bosun-demo-Sandbox');
    sandbox.resourceCountIs('AWS::SecretsManager::ResourcePolicy', 2);
  });

  it('gives the tenants with a dataset their tms target from the connection that was passed in', () => {
    synth.template('Bosun-demo-Tenant-hanse').resourceCountIs('AWS::BedrockAgentCore::GatewayTarget', 2);
    synth.template('Bosun-demo-Tenant-studio').resourceCountIs('AWS::BedrockAgentCore::GatewayTarget', 0);
  });
});
