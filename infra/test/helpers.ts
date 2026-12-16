import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { StageName } from '@bosun/contracts';
import { App, type Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { type BosunStacks, type BuildOptions, buildStacks } from '../lib/app.ts';
import { type DeployInputs, type LoadedStage, loadStage } from '../lib/config.ts';

type Env = Readonly<Record<string, string | undefined>>;

/** No account, no owner: the placeholder configuration that `npm run synth` uses. */
export const NO_ENV: Env = {};

/** Three different accounts, as in the demo stage, to exercise every cross-account path. */
export const THREE_ACCOUNTS: Env = {
  BOSUN_ACCOUNT_CELL: '111111111111',
  BOSUN_ACCOUNT_POOL: '222222222222',
  BOSUN_ACCOUNT_SANDBOX: '333333333333',
  BOSUN_OWNER_EMAIL: 'owner@example.com',
};

/** What `scripts/deploy.ts` reads between stacks and passes as context. Syntactically valid, not real. */
export const DEPLOY_INPUTS: DeployInputs = {
  controlPlaneImageDigest: `sha256:${'a'.repeat(64)}`,
  agentHostImageDigest: `sha256:${'b'.repeat(64)}`,
  runContextPublicKey: 'cnVuLWNvbnRleHQta2V5',
  approvalPublicKey: 'YXBwcm92YWwta2V5',
  webOrigin: 'https://d111111abcdef8.cloudfront.net',
  sandboxConnection: {
    apiUrl: 'https://abc123.execute-api.us-east-1.amazonaws.com',
    discoveryUrl:
      'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example/.well-known/openid-configuration',
    clientIds: { hanse: 'client-hanse', northwind: 'client-northwind' },
    clientSecretArns: {
      hanse: 'arn:aws:secretsmanager:us-east-1:333333333333:secret:bosun/demo/sandbox/tms/hanse-AbCdEf',
      northwind:
        'arn:aws:secretsmanager:us-east-1:333333333333:secret:bosun/demo/sandbox/tms/northwind-AbCdEf',
    },
  },
};

const INFRA_DIR = fileURLToPath(new URL('../', import.meta.url));
let counter = 0;

function cdkJsonContext(): Record<string, unknown> {
  const parsed = JSON.parse(readFileSync(`${INFRA_DIR}cdk.json`, 'utf8')) as {
    context: Record<string, unknown>;
  };
  return parsed.context;
}

export interface Synthesized {
  readonly app: App;
  readonly loaded: LoadedStage;
  readonly stacks: BosunStacks;
  /** The template of a stack, by stack id (`Bosun-dev-Cell`). */
  template(stackId: string): Template;
  /** The template as plain JSON. */
  json(stackId: string): TemplateJson;
}

export interface TemplateJson {
  readonly Resources: Record<string, ResourceJson>;
  readonly Outputs?: Record<string, unknown>;
}

export interface ResourceJson {
  readonly Type: string;
  readonly Properties?: Record<string, unknown>;
  readonly DependsOn?: string | string[];
  readonly DeletionPolicy?: string;
}

/**
 * Builds the stacks of a stage as `bin/bosun.ts` does, with the feature flags of `cdk.json`, without
 * bundling the Lambda functions (esbuild runs in the real synth, not in every test) and with the cloud
 * assembly inside `infra/cdk.out`.
 */
export function synthesize(
  stage: StageName,
  env: Env = NO_ENV,
  inputs: DeployInputs = {},
  options: BuildOptions = {},
): Synthesized {
  counter += 1;
  const app = new App({
    outdir: `${INFRA_DIR}cdk.out/test/${process.pid}-${counter}`,
    context: { ...cdkJsonContext(), 'aws:cdk:bundling-stacks': [] },
  });
  const loaded = loadStage(stage, env);
  const stacks = buildStacks(app, loaded, inputs, options);
  const byId = new Map<string, Stack>(stacks.all.map((stack) => [stack.stackName, stack]));
  const templates = new Map<string, Template>();
  const template = (stackId: string): Template => {
    const cached = templates.get(stackId);
    if (cached !== undefined) return cached;
    const stack = byId.get(stackId);
    if (stack === undefined) throw new Error(`No stack "${stackId}". Stacks: ${[...byId.keys()].join(', ')}`);
    const created = Template.fromStack(stack);
    templates.set(stackId, created);
    return created;
  };
  return { app, loaded, stacks, template, json: (stackId) => template(stackId).toJSON() as TemplateJson };
}

const cache = new Map<string, Synthesized>();

/** The placeholder synthesis of a stage, built once per test file. */
export function placeholderStage(stage: StageName): Synthesized {
  const cached = cache.get(stage);
  if (cached !== undefined) return cached;
  const created = synthesize(stage);
  cache.set(stage, created);
  return created;
}

export function resourcesOfType(template: TemplateJson, type: string): [string, ResourceJson][] {
  return Object.entries(template.Resources).filter(([, resource]) => resource.Type === type);
}

/**
 * A property of a resource, read as the shape the test expects. A missing resource or property fails the
 * test here, with a message, instead of somewhere later with a TypeError.
 */
export function property<Shape>(resource: ResourceJson | undefined, name: string): Shape {
  const value = resource?.Properties?.[name];
  if (value === undefined) throw new Error(`The resource has no property "${name}".`);
  return value as Shape;
}

// --- IAM statements ---------------------------------------------------------------------------------

export interface Statement {
  /** `<logical id>` of the resource that holds the statement, and where in it. */
  readonly source: string;
  readonly kind: 'identity' | 'trust' | 'resource';
  readonly effect: string;
  readonly actions: string[];
  /** Resources as strings; CloudFormation functions are rendered by `render`. */
  readonly resources: string[];
  readonly conditions: Record<string, Record<string, unknown>>;
  readonly raw: Record<string, unknown>;
}

/**
 * Renders a CloudFormation value as one string. A reference becomes `<Ref:Id>` or `<GetAtt:Id.Attribute>`,
 * so a pattern test can tell a literal from something only known at deployment.
 */
export function render(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'object' || value === null) return '<unknown>';
  const node = value as Record<string, unknown>;
  if ('Ref' in node) return `<Ref:${String(node.Ref)}>`;
  if ('Fn::GetAtt' in node) return `<GetAtt:${(node['Fn::GetAtt'] as string[]).join('.')}>`;
  if ('Fn::Join' in node) {
    const [separator, parts] = node['Fn::Join'] as [string, unknown[]];
    return parts.map(render).join(separator);
  }
  if ('Fn::GetStackOutput' in node) {
    const output = node['Fn::GetStackOutput'] as { StackName: string; OutputName: string };
    return `<Output:${output.StackName}.${output.OutputName}>`;
  }
  if ('Fn::ImportValue' in node) return `<Import:${render(node['Fn::ImportValue'])}>`;
  return `<${Object.keys(node).join(',')}>`;
}

const list = (value: unknown): unknown[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

function statementsOf(document: unknown, source: string, kind: Statement['kind']): Statement[] {
  if (typeof document !== 'object' || document === null) return [];
  const statements = list((document as Record<string, unknown>).Statement);
  return statements.map((entry) => {
    const raw = entry as Record<string, unknown>;
    return {
      source,
      kind,
      effect: String(raw.Effect),
      actions: list(raw.Action).map(render),
      resources: list(raw.Resource).map(render),
      conditions: (raw.Condition ?? {}) as Record<string, Record<string, unknown>>,
      raw,
    };
  });
}

/** Every IAM policy statement in a template: identity policies, trust policies and resource policies. */
export function statements(template: TemplateJson): Statement[] {
  const found: Statement[] = [];
  for (const [id, resource] of Object.entries(template.Resources)) {
    const properties = resource.Properties ?? {};
    switch (resource.Type) {
      case 'AWS::IAM::Policy':
      case 'AWS::IAM::ManagedPolicy':
        found.push(...statementsOf(properties.PolicyDocument, id, 'identity'));
        break;
      case 'AWS::IAM::Role':
        found.push(...statementsOf(properties.AssumeRolePolicyDocument, id, 'trust'));
        for (const inline of list(properties.Policies)) {
          found.push(...statementsOf((inline as Record<string, unknown>).PolicyDocument, id, 'identity'));
        }
        break;
      case 'AWS::S3::BucketPolicy':
      case 'AWS::SQS::QueuePolicy':
      case 'AWS::SNS::TopicPolicy':
        found.push(...statementsOf(properties.PolicyDocument, id, 'resource'));
        break;
      case 'AWS::KMS::Key':
        found.push(...statementsOf(properties.KeyPolicy, id, 'resource'));
        break;
      case 'AWS::SecretsManager::ResourcePolicy':
        found.push(...statementsOf(properties.ResourcePolicy, id, 'resource'));
        break;
      case 'AWS::ECR::Repository':
        found.push(...statementsOf(properties.RepositoryPolicyText, id, 'resource'));
        break;
      case 'AWS::Events::EventBusPolicy':
        found.push(...statementsOf({ Statement: properties.Statement }, id, 'resource'));
        break;
      default:
        break;
    }
  }
  return found;
}

/** The identity-policy statements attached to the role with this `RoleName`. */
export function statementsOfRole(template: TemplateJson, roleName: string): Statement[] {
  const role = Object.entries(template.Resources).find(
    ([, resource]) => resource.Type === 'AWS::IAM::Role' && resource.Properties?.RoleName === roleName,
  );
  if (role === undefined) throw new Error(`No role named "${roleName}" in the template.`);
  const [roleId] = role;
  const attached = Object.entries(template.Resources)
    .filter(([, resource]) => {
      if (resource.Type !== 'AWS::IAM::Policy') return false;
      return list(resource.Properties?.Roles).some((ref) => render(ref) === `<Ref:${roleId}>`);
    })
    .map(([id]) => id);
  return statements(template).filter(
    (statement) =>
      statement.kind === 'identity' && (statement.source === roleId || attached.includes(statement.source)),
  );
}

/** True if an IAM resource pattern (`*` and `?` wildcards) matches the ARN. */
export function iamPatternMatches(pattern: string, arn: string): boolean {
  const expression = pattern
    .split('')
    .map((character) => {
      if (character === '*') return '.*';
      if (character === '?') return '.';
      return character.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  return new RegExp(`^${expression}$`).test(arn);
}
