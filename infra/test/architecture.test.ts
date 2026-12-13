import {
  agentContextName,
  ENVIRONMENTS,
  type StageName,
  stateMachineName,
  TenantIdSchema,
  WorkflowNameSchema,
} from '@bosun/contracts';
import { CfnResource, type Stack } from 'aws-cdk-lib';
import type { IConstruct } from 'constructs';
import { describe, expect, it } from 'vitest';
import {
  CONDITIONS,
  type ConditionName,
  type ConstructEntry,
  type DeployedResource,
  type ModelNode,
  type RuntimeResource,
  STACKS,
  type StackKey,
  views,
} from '../../demo/architecture/src/model.mjs';
import { DEPLOY_INPUTS, type Synthesized, synthesize, THREE_ACCOUNTS } from './helpers.ts';

/**
 * The architecture page (demo/architecture) draws what the CDK app deploys. Every construct path a node
 * names must exist in the synthesized stacks of both stages, and every resource of the kinds below must be
 * drawn in at least one view, so neither side can change without the other.
 *
 * Synthesized with three accounts and every optional part switched on (mail for all tenants, Slack for
 * hanse), so that each conditional construct can be checked both where it exists and where it must not.
 */

const SLACK_TENANTS = [TenantIdSchema.parse('hanse')];
const INPUTS = { ...DEPLOY_INPUTS, mailFrom: 'notifications@example.com', slackTenants: SLACK_TENANTS };
const STAGES: readonly StageName[] = ['dev', 'demo'];

/** Resource types that must each appear in a view, unless allow-listed below with a reason. */
const DRAWN_TYPES = [
  'AWS::Lambda::Function',
  'AWS::BedrockAgentCore::Gateway',
  'AWS::BedrockAgentCore::GatewayTarget',
  'AWS::BedrockAgentCore::Runtime',
  'AWS::BedrockAgentCore::PolicyEngine',
  'AWS::BedrockAgentCore::OAuth2CredentialProvider',
  'AWS::BedrockAgentCore::ApiKeyCredentialProvider',
  'AWS::DynamoDB::Table',
  'AWS::S3::Bucket',
  'AWS::SQS::Queue',
  'AWS::Events::EventBus',
  'AWS::Cognito::UserPool',
  'AWS::KMS::Key',
  'AWS::SecretsManager::Secret',
  'AWS::RDS::DBCluster',
  'AWS::ECS::Service',
  'AWS::ElasticLoadBalancingV2::LoadBalancer',
  'AWS::CloudFront::Distribution',
  'AWS::ApiGatewayV2::Api',
  'AWS::Bedrock::ApplicationInferenceProfile',
  'AWS::Bedrock::Guardrail',
];

/** Resources of those types that no view draws, by `<stack key>/<construct path>`, and why. */
const NOT_DRAWN: Readonly<Record<string, string>> = {
  'Cell/LogBucket': 'access logs of the cell; no request path touches it',
  'Web/LogBucket': 'access logs of the web bucket and CloudFront; no request path touches it',
  'Pool/LogBucket': 'access logs of the data bucket; no request path touches it',
  'Build/SourceBucket': 'input of the image build, not part of the running platform',
  'Pool/AWS679f53fac002430cb0da5b7982bd2287':
    "aws-cdk-lib's singleton function behind the TransactionSearch custom resources; it runs only during deployment",
  'Sandbox/ClientSecretKey':
    'exists only with separate accounts, to let the pool read the sandbox client secrets drawn in the Security view',
};

interface StackInstance {
  readonly key: StackKey;
  readonly stack: Stack;
  readonly tenant: string | null;
}

interface Located {
  readonly view: string;
  readonly node: string;
  readonly path: string;
  readonly instance: StackInstance;
}

function instances(synth: Synthesized): StackInstance[] {
  const { stacks } = synth;
  const single: [StackKey, Stack][] = [
    ['Guardrails', stacks.guardrails],
    ['Build', stacks.build],
    ['Cell', stacks.cell],
    ['Web', stacks.web],
    ['Pool', stacks.pool],
    ['Sandbox', stacks.sandbox],
  ];
  return [
    ...single.map(([key, stack]) => ({ key, stack, tenant: null })),
    ...[...stacks.tenants].map(([tenant, stack]) => ({ key: 'Tenant' as const, stack, tenant })),
  ];
}

function isDeployed(node: ModelNode): node is ModelNode & { resource: DeployedResource } {
  return node.resource.stack !== null;
}

function entryPath(entry: ConstructEntry): string {
  return typeof entry === 'string' ? entry : entry.path;
}

function entryCondition(entry: ConstructEntry): ConditionName | null {
  return typeof entry === 'string' ? null : entry.when;
}

/** `<env>/Gateway` → `test/Gateway`, `prod/Gateway`. */
function expandEnv(path: string): string[] {
  return path.includes('<env>') ? ENVIRONMENTS.map((env) => path.replaceAll('<env>', env)) : [path];
}

/** The constructs at a path relative to the stack; a last segment ending in `*` matches by prefix. */
function resolve(stack: Stack, path: string): IConstruct[] {
  const segments = path.split('/');
  const last = segments.pop() ?? '';
  let scope: IConstruct | undefined = stack;
  for (const segment of segments) {
    scope = scope?.node.tryFindChild(segment);
    if (scope === undefined) return [];
  }
  if (last.endsWith('*')) {
    const prefix = last.slice(0, -1);
    return scope.node.children.filter((child) => child.node.id.startsWith(prefix));
  }
  const child = scope.node.tryFindChild(last);
  return child === undefined ? [] : [child];
}

function conditionHolds(condition: ConditionName, synth: Synthesized, tenant: string | null): boolean {
  if (tenant === null) return false;
  if (condition === 'tms') return tenant in synth.loaded.settings.tmsDatasetByTenant;
  if (condition === 'slack') return SLACK_TENANTS.some((id) => id === tenant);
  return INPUTS.mailFrom !== undefined;
}

function relativePath(construct: IConstruct, stack: Stack): string {
  return construct.node.path.slice(stack.node.path.length + 1);
}

describe('architecture page model', () => {
  const nodes = views.flatMap((view) => view.nodes.map((node) => ({ view: view.id, node })));

  it('names stacks of the CDK app and paths relative to them', () => {
    for (const { view, node } of nodes) {
      if (!isDeployed(node)) continue;
      const where = `${view}/${node.id}`;
      expect(Object.keys(STACKS), where).toContain(node.resource.stack);
      expect(node.resource.constructs.length, where).toBeGreaterThan(0);
      for (const entry of node.resource.constructs) {
        const path = entryPath(entry);
        expect(path, where).not.toMatch(/^\/|<stage>|<tenant>|Bosun-/);
        const condition = entryCondition(entry);
        if (condition !== null) {
          expect(Object.keys(CONDITIONS), where).toContain(condition);
          expect(node.resource.stack, `${where}: conditions exist only in Tenant stacks`).toBe('Tenant');
        }
      }
    }
  });

  it('draws a node as optional exactly when everything it stands for is optional', () => {
    for (const { view, node } of nodes) {
      if (!isDeployed(node)) continue;
      const optional = node.resource.constructs.every((entry) => {
        const condition = entryCondition(entry);
        return condition !== null && CONDITIONS[condition].optional;
      });
      expect(node.optional === true, `${view}/${node.id}`).toBe(optional);
      expect(node.runtime, `${view}/${node.id}: a deployed node is not a run-time one`).toBeUndefined();
    }
  });

  it('names run-time resources the way the control plane deployer does', () => {
    const tenant = TenantIdSchema.parse('hanse');
    const workflow = WorkflowNameSchema.parse('ocean-import');
    const expected = new Set(
      ENVIRONMENTS.flatMap((env) => [
        stateMachineName('dev', tenant, env, workflow),
        agentContextName('dev', tenant, env),
      ]),
    );
    const runtimeNodes = nodes.filter(({ node }) => node.runtime === true);
    expect(runtimeNodes.length).toBeGreaterThan(0);
    for (const { view, node } of runtimeNodes) {
      const resource = node.resource as RuntimeResource;
      expect(resource, `${view}/${node.id}`).toMatchObject({
        stack: null,
        createdBy: 'control plane deployer',
        account: 'pool',
      });
      const rendered = ENVIRONMENTS.map((env) =>
        resource.name
          .replaceAll('<stage>', 'dev')
          .replaceAll('<tenant>', tenant)
          .replaceAll('<env>', env)
          .replaceAll('<workflow>', workflow),
      );
      for (const name of rendered) expect(expected, `${view}/${node.id}: ${name}`).toContain(name);
    }
  });

  describe.each(STAGES)('stage %s', (stage) => {
    const synth = synthesize(stage, THREE_ACCOUNTS, INPUTS);
    const all = instances(synth);
    const drawn: Located[] = [];

    it('has every construct a node names, and conditional ones only where their condition holds', () => {
      const missing: string[] = [];
      const unexpected: string[] = [];
      for (const { view, node } of nodes) {
        if (!isDeployed(node)) continue;
        for (const instance of all.filter((candidate) => candidate.key === node.resource.stack)) {
          for (const entry of node.resource.constructs) {
            const condition = entryCondition(entry);
            const expectedHere = condition === null || conditionHolds(condition, synth, instance.tenant);
            for (const path of expandEnv(entryPath(entry))) {
              const found = resolve(instance.stack, path);
              const where = `${view}/${node.id}: ${instance.stack.stackName}/${path}`;
              if (expectedHere && found.length === 0) missing.push(where);
              if (!expectedHere && found.length > 0) unexpected.push(where);
              for (const construct of found) {
                drawn.push({ view, node: node.id, path: construct.node.path, instance });
              }
            }
          }
        }
      }
      expect(missing, 'drawn but not deployed').toEqual([]);
      expect(unexpected, 'deployed where its condition does not hold').toEqual([]);
    });

    it('draws every deployed resource of the important kinds', () => {
      const drawnPaths = drawn.map((located) => located.path);
      const undrawn: string[] = [];
      const allowed = new Set<string>();
      for (const instance of all) {
        for (const construct of instance.stack.node.findAll()) {
          if (!(construct instanceof CfnResource)) continue;
          if (!DRAWN_TYPES.includes(construct.cfnResourceType)) continue;
          const path = construct.node.path;
          if (drawnPaths.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) continue;
          const relative = relativePath(construct, instance.stack);
          const listed = Object.keys(NOT_DRAWN).find(
            (key) =>
              key === `${instance.key}/${relative}` || `${instance.key}/${relative}`.startsWith(`${key}/`),
          );
          if (listed !== undefined) {
            allowed.add(listed);
            continue;
          }
          undrawn.push(`${instance.stack.stackName}/${relative} [${construct.cfnResourceType}]`);
        }
      }
      expect(undrawn, 'deployed but drawn in no view').toEqual([]);
      // A stale entry in the allow-list fails too.
      expect([...allowed].sort()).toEqual(Object.keys(NOT_DRAWN).sort());
    });
  });
});
