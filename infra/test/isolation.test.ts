import {
  agentRuntimeName,
  ENVIRONMENTS,
  type Environment,
  gatewayName,
  LANES,
  laneClientSecretName,
  ledgerPartitionKey,
  policyEngineName,
  stateMachineName,
  TAG_KEYS,
  TenantIdSchema,
  tenantParameterName,
  WorkflowNameSchema,
} from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import {
  agentHostRoleName,
  gatewayRoleName,
  interceptorFunctionName,
  interceptorRoleName,
} from '../lib/names.ts';
import {
  iamPatternMatches,
  placeholderStage,
  property,
  resourcesOfType,
  type Statement,
  statements,
  statementsOfRole,
  synthesize,
  type TemplateJson,
} from './helpers.ts';

/**
 * Tenant isolation in a pool account (design §5.3), proven on the synthesised policies.
 *
 * For each tenant the test builds the ARNs of what that tenant owns (its gateways, engines, runtimes, state
 * machines, lane secrets, parameters, objects, ledger partitions, roles and functions) and then checks
 * every Allow statement that another tenant's principal holds: no resource pattern in it may match one of
 * those ARNs. Where a pattern must be broad (an action without a resource type, or resources whose ids are
 * generated at run time), a condition has to tie the statement to the principal's own tenant.
 */

const stage = 'dev';
const ACCOUNT = '000000000000';
const REGION = 'us-east-1';
const BUCKET_ARN = `arn:aws:s3:::bosun-${stage}-data-${ACCOUNT}-${REGION}`;
const TENANTS = ['hanse', 'northwind', 'studio'].map((id) => TenantIdSchema.parse(id));
const workflow = WorkflowNameSchema.parse('manifest-discrepancy');
const arn = (service: string, resource: string) => `arn:aws:${service}:${REGION}:${ACCOUNT}:${resource}`;

/** Concrete ARNs of everything one tenant owns in the pool account. */
function ownedBy(tenant: string): string[] {
  const tenantId = TenantIdSchema.parse(tenant);
  const owned: string[] = [];
  for (const environment of ENVIRONMENTS) {
    const gateway = gatewayName(stage, tenantId, environment);
    const runtime = agentRuntimeName(stage, tenantId, environment);
    owned.push(
      arn('bedrock-agentcore', `gateway/${gateway}-a1b2c3d4e5`),
      arn('bedrock-agentcore', `gateway/${gateway}-a1b2c3d4e5/target/TARGET12345`),
      arn('bedrock-agentcore', `policy-engine/${policyEngineName(stage, tenantId, environment)}-a1b2c3d4e5`),
      arn('bedrock-agentcore', `runtime/${runtime}-a1b2c3d4e5`),
      arn('bedrock-agentcore', `runtime/${runtime}-a1b2c3d4e5/runtime-endpoint/live`),
      arn('bedrock-agentcore', `workload-identity-directory/default/workload-identity/${gateway}-a1b2c3d4e5`),
      arn('bedrock-agentcore', `workload-identity-directory/default/workload-identity/${runtime}-a1b2c3d4e5`),
      arn('bedrock-agentcore', `token-vault/default/oauth2credentialprovider/${gateway}-tms`),
      arn('states', `stateMachine:${stateMachineName(stage, tenantId, environment, workflow)}`),
      arn('states', `execution:${stateMachineName(stage, tenantId, environment, workflow)}:run-01`),
      arn('ssm', `parameter${tenantParameterName(stage, tenantId, environment, 'gateway-url')}`),
      arn('ssm', `parameter${tenantParameterName(stage, tenantId, environment, 'agent-context-arn')}`),
      `${BUCKET_ARN}/${tenant}/${environment}/payloads/run-01/input.json`,
      `${BUCKET_ARN}/${tenant}/${environment}/audit/run-01/00000001.json`,
      arn('lambda', `function:${interceptorFunctionName(stage, tenantId, environment, 'request')}`),
      arn('lambda', `function:${interceptorFunctionName(stage, tenantId, environment, 'response')}`),
      arn('logs', `log-group:/aws/bedrock-agentcore/runtimes/${runtime}-a1b2c3d4e5-live`),
      `arn:aws:iam::${ACCOUNT}:role/${interceptorRoleName(stage, tenantId, environment)}`,
      `arn:aws:iam::${ACCOUNT}:role/${agentHostRoleName(stage, tenantId, environment)}`,
      `arn:aws:iam::${ACCOUNT}:role/${gatewayRoleName(stage, tenantId, environment)}`,
    );
    for (const lane of LANES) {
      owned.push(
        arn('secretsmanager', `secret:${laneClientSecretName(stage, tenantId, environment, lane)}-AbCdEf`),
      );
    }
  }
  owned.push(
    `${BUCKET_ARN}/${tenant}/bundles/${'0'.repeat(64)}.json`,
    `arn:aws:iam::${ACCOUNT}:role/bosun-${stage}-${tenant}-persona-ops-restricted`,
    arn('secretsmanager', `secret:bosun/${stage}/${tenant}/connections/slack-AbCdEf`),
    arn('lambda', `function:bosun-${stage}-${tenant}-mail-target`),
  );
  return owned;
}

/** Actions that IAM evaluates without a resource: a `*` there reaches no tenant's data. */
const NO_RESOURCE_LEVEL = [
  /^xray:/,
  /^ecr:GetAuthorizationToken$/,
  /^cloudwatch:PutMetricData$/,
  /^logs:DescribeLogGroups$/,
  /^states:SendTask(Success|Failure|Heartbeat)$/,
];

/**
 * References to resources of other stacks, replaced by what they are at deployment. Anything still in
 * angle brackets afterwards is a resource of the statement's own stack, which cannot be another tenant's.
 */
function concrete(resource: string): string {
  return resource.replace(/<Output:Bosun-dev-Pool\.[A-Za-z0-9]*DataBucket[A-Za-z0-9]*>/g, BUCKET_ARN);
}

/** The statements of `holder` that reach a resource owned by `other`, as readable strings. */
function reaches(holder: Statement[], other: string, boundTo: (statement: Statement) => boolean): string[] {
  const targets = ownedBy(other);
  const found: string[] = [];
  for (const statement of holder) {
    if (statement.effect !== 'Allow') continue;
    if (statement.actions.every((action) => NO_RESOURCE_LEVEL.some((allowed) => allowed.test(action))))
      continue;
    if (boundTo(statement)) continue;
    for (const resource of statement.resources.map(concrete)) {
      const hit = targets.find((target) => iamPatternMatches(resource, target));
      if (hit !== undefined)
        found.push(`${statement.source} [${statement.actions.join(',')}] ${resource} reaches ${hit}`);
    }
  }
  return found;
}

/** True if a condition limits the statement to resources tagged with this tenant. */
const boundByResourceTag = (tenant: string) => (statement: Statement) =>
  statement.conditions.StringEquals?.[`aws:ResourceTag/${TAG_KEYS.tenant}`] === tenant;

const identity = (template: TemplateJson) =>
  statements(template).filter((statement) => statement.kind === 'identity');

describe('the fixture of the proof', () => {
  it('matches IAM patterns the way IAM does', () => {
    expect(iamPatternMatches('arn:aws:s3:::b/hanse/*', 'arn:aws:s3:::b/hanse/test/x')).toBe(true);
    expect(iamPatternMatches('arn:aws:s3:::b/hanse/*', 'arn:aws:s3:::b/hanseatic/test/x')).toBe(false);
    expect(iamPatternMatches('arn:aws:x:::secret:a-??????', 'arn:aws:x:::secret:a-AbCdEf')).toBe(true);
    expect(iamPatternMatches('*', 'anything')).toBe(true);
  });

  it('would catch a tenant role that reached another tenant', () => {
    const leak: Statement = {
      source: 'Leak',
      kind: 'identity',
      effect: 'Allow',
      actions: ['secretsmanager:GetSecretValue'],
      resources: [arn('secretsmanager', `secret:bosun/${stage}/*`)],
      conditions: {},
      raw: {},
    };
    expect(reaches([leak], 'northwind', () => false)).not.toEqual([]);
    const stageWide: Statement = {
      ...leak,
      actions: ['states:StartExecution'],
      resources: [arn('states', 'stateMachine:bosun-dev-*')],
    };
    expect(reaches([stageWide], 'northwind', () => false)).not.toEqual([]);
  });
});

describe.each(TENANTS)('the slice of %s', (tenant) => {
  const template = placeholderStage(stage).json(`Bosun-dev-Tenant-${tenant}`);
  const others = TENANTS.filter((other) => other !== tenant);

  it('holds no identity statement that reaches a resource of another tenant', () => {
    const holder = identity(template);
    expect(holder.length).toBeGreaterThan(10);
    for (const other of others) {
      expect(reaches(holder, other, boundByResourceTag(tenant))).toEqual([]);
    }
  });

  it('is not reached by a tenant whose id merely starts with its own', () => {
    // `hanse` must not match `hanseatic`: names are joined with separators that a pattern has to include.
    const lookalike = `${tenant}x`.slice(0, 20);
    expect(reaches(identity(template), lookalike, boundByResourceTag(tenant))).toEqual([]);
  });

  it('reaches its own resources (the proof is not vacuous)', () => {
    const own = ownedBy(tenant);
    const patterns = identity(template)
      .filter((statement) => statement.effect === 'Allow')
      .flatMap((statement) => statement.resources.map(concrete));
    const matched = own.filter((target) => patterns.some((pattern) => iamPatternMatches(pattern, target)));
    expect(matched.some((target) => target.includes(':gateway/'))).toBe(true);
    expect(matched.some((target) => target.includes('/bundles/'))).toBe(true);
    expect(matched.some((target) => target.includes('workload-identity/'))).toBe(true);
  });

  it('gives every role a trust policy that only its own service or its own agent hosts satisfy', () => {
    for (const [, role] of resourcesOfType(template, 'AWS::IAM::Role')) {
      const name = String(role.Properties?.RoleName);
      expect(name.startsWith(`bosun-${stage}-${tenant}-`)).toBe(true);
      const trust = property<{ Statement: Record<string, unknown>[] }>(
        role,
        'AssumeRolePolicyDocument',
      ).Statement;
      for (const statement of trust) {
        const principal = statement.Principal as { Service?: string; AWS?: unknown };
        const condition = (statement.Condition ?? {}) as Record<string, Record<string, unknown>>;
        if (name.includes('-persona-')) {
          // This tenant's own agent hosts, and the control plane's context explorer. Never another tenant's
          // agent host: the control plane chooses the persona role of the signed-in user's tenant.
          const trusted = condition.ArnEquals?.['aws:PrincipalArn'];
          expect([
            ENVIRONMENTS.map(
              (environment) =>
                `arn:aws:iam::${ACCOUNT}:role/bosun-${stage}-${tenant}-${environment}-agent-host`,
            ),
            `arn:aws:iam::${ACCOUNT}:role/bosun-${stage}-control-plane-task`,
          ]).toContainEqual(trusted);
          for (const other of others) expect(JSON.stringify(trusted)).not.toContain(`-${other}-`);
        } else if (principal.Service === 'bedrock-agentcore.amazonaws.com') {
          expect(condition.StringEquals?.['aws:SourceAccount']).toBe(ACCOUNT);
          const source = String(condition.ArnLike?.['aws:SourceArn']);
          expect(source).toMatch(
            new RegExp(`:(gateway/bosun-${stage}-${tenant}-|runtime/bosun_${stage}_${tenant}_)(test|prod)`),
          );
          for (const other of others) {
            expect(ownedBy(other).some((target) => iamPatternMatches(source, target))).toBe(false);
          }
        } else {
          expect(principal.Service).toBe('lambda.amazonaws.com');
        }
      }
    }
  });

  it('tags its interceptor roles with the tenant and the environment the session role will accept', () => {
    for (const environment of ENVIRONMENTS) {
      const [, role] =
        resourcesOfType(template, 'AWS::IAM::Role').find(
          ([, candidate]) =>
            candidate.Properties?.RoleName === interceptorRoleName(stage, tenant, environment),
        ) ?? [];
      const tags = Object.fromEntries(
        property<{ Key: string; Value: string }[]>(role, 'Tags').map((tag) => [tag.Key, tag.Value]),
      );
      expect(tags[TAG_KEYS.tenant]).toBe(tenant);
      expect(tags[TAG_KEYS.environment]).toBe(environment);
      const own = statementsOfRole(template, interceptorRoleName(stage, tenant, environment));
      const dataActions = own.flatMap((statement) =>
        statement.actions.filter((action) => /^(s3|dynamodb|secretsmanager|ssm|kms):/.test(action)),
      );
      // No data permission of its own: everything goes through the tenant session.
      expect(dataActions).toEqual([]);
    }
  });
});

describe('the tenant-session role of the pool account', () => {
  const template = placeholderStage(stage).json('Bosun-dev-Pool');
  const roleName = `bosun-${stage}-tenant-session`;
  const tenantVariable = `\${aws:PrincipalTag/${TAG_KEYS.tenant}}`;
  const environmentVariable = `\${aws:PrincipalTag/${TAG_KEYS.environment}}`;

  /** The role's policy as IAM evaluates it for a session tagged with this tenant and environment. */
  function asSession(tenant: string, environment: Environment): Statement[] {
    const substitute = (text: string) =>
      text.replaceAll(tenantVariable, tenant).replaceAll(environmentVariable, environment);
    return statementsOfRole(template, roleName).map((statement) => ({
      ...statement,
      resources: statement.resources.map((resource) =>
        substitute(resource).replace(/<GetAtt:DataBucket[A-Za-z0-9]+\.Arn>/g, BUCKET_ARN),
      ),
      conditions: JSON.parse(substitute(JSON.stringify(statement.conditions))) as Statement['conditions'],
    }));
  }

  it('scopes every statement by the session tags or by a service condition', () => {
    for (const statement of statementsOfRole(template, roleName)) {
      const text = JSON.stringify([statement.resources, statement.conditions]);
      const byTag = text.includes(tenantVariable);
      const keyThroughStorage =
        statement.actions.every((action) => action.startsWith('kms:')) &&
        'kms:ViaService' in (statement.conditions.StringEquals ?? {});
      expect(byTag || keyThroughStorage, `${statement.raw.Sid}`).toBe(true);
    }
  });

  it.each(ENVIRONMENTS)('gives a %s session of one tenant nothing of another tenant', (environment) => {
    for (const tenant of TENANTS) {
      const session = asSession(tenant, environment);
      for (const other of [...TENANTS.filter((candidate) => candidate !== tenant), `${tenant}x`]) {
        expect(reaches(session, other, boundByResourceTag(tenant))).toEqual([]);
      }
    }
  });

  it('gives a session what its own tenant environment owns (the proof is not vacuous)', () => {
    const patterns = asSession('hanse', 'test')
      .filter((statement) => statement.effect === 'Allow')
      .flatMap((statement) => statement.resources);
    const reached = (fragment: string) =>
      ownedBy('hanse').some(
        (target) =>
          target.includes(fragment) && patterns.some((pattern) => iamPatternMatches(pattern, target)),
      );
    expect(reached('/hanse/test/payloads/')).toBe(true);
    expect(reached('/hanse/bundles/')).toBe(true);
    expect(reached('secret:bosun/dev/hanse/test/lane/step')).toBe(true);
    expect(reached('parameter/bosun/dev/tenants/hanse/test/gateway-url')).toBe(true);
  });

  it('gives a test session nothing of the same tenant in prod, except the shared bundles', () => {
    const session = asSession('hanse', 'test');
    const prod = ownedBy('hanse').filter((target) => /[-_/]prod[-_/]/.test(target));
    const reached = session
      .filter((statement) => statement.effect === 'Allow' && !boundByResourceTag('hanse')(statement))
      .flatMap((statement) => statement.resources)
      .filter((pattern) => prod.some((target) => iamPatternMatches(pattern, target)));
    expect(reached).toEqual([]);
  });

  it('limits table access to the partitions of the session tenant and environment', () => {
    const tables = asSession('hanse', 'test').filter((statement) =>
      statement.actions.some((action) => action.startsWith('dynamodb:')),
    );
    expect(tables).toHaveLength(1);
    const [statement] = tables;
    expect(statement?.resources.sort()).toEqual([
      arn('dynamodb', 'table/bosun-dev-ledger-test'),
      arn('dynamodb', 'table/bosun-dev-steps-test'),
    ]);
    expect(statement?.actions).not.toContain('dynamodb:Scan');
    const keys = statement?.conditions['ForAllValues:StringLike']?.['dynamodb:LeadingKeys'] as string[];
    const allows = (partitionKey: string) => keys.some((pattern) => iamPatternMatches(pattern, partitionKey));
    const own = ledgerPartitionKey(TenantIdSchema.parse('hanse'), 'test');
    expect(allows(own)).toBe(true);
    expect(allows(`${own}#run-01`)).toBe(true);
    expect(allows(ledgerPartitionKey(TenantIdSchema.parse('northwind'), 'test'))).toBe(false);
    expect(allows(ledgerPartitionKey(TenantIdSchema.parse('hanse'), 'prod'))).toBe(false);
    expect(allows(ledgerPartitionKey(TenantIdSchema.parse('hansex'), 'test'))).toBe(false);
    expect(allows('hanse#testing')).toBe(false);
  });

  it('can only be assumed with a tenant and an environment tag, by an executor or by a role tagged for that tenant', () => {
    const [, role] =
      resourcesOfType(template, 'AWS::IAM::Role').find(
        ([, candidate]) => candidate.Properties?.RoleName === roleName,
      ) ?? [];
    const trust = property<{ Statement: Record<string, unknown>[] }>(
      role,
      'AssumeRolePolicyDocument',
    ).Statement;
    const allowing = trust.filter((statement) => statement.Effect === 'Allow');
    expect(allowing.length).toBeGreaterThanOrEqual(3);
    for (const statement of allowing) {
      const condition = statement.Condition as Record<string, Record<string, unknown>>;
      // Only the two session tags may be passed.
      expect(condition['ForAllValues:StringEquals']?.['aws:TagKeys']).toEqual([
        TAG_KEYS.tenant,
        TAG_KEYS.environment,
      ]);
      const principalArn = JSON.stringify(condition.ArnEquals ?? condition.ArnLike);
      if (principalArn.includes('-executor-')) {
        // An executor serves every tenant of its environment: it must name a tenant and its own environment.
        const environment = principalArn.includes('-executor-test') ? 'test' : 'prod';
        expect(condition.StringEquals?.[`aws:RequestTag/${TAG_KEYS.environment}`]).toBe(environment);
        expect(condition.Null?.[`aws:RequestTag/${TAG_KEYS.tenant}`]).toBe('false');
      } else {
        // A tenant-bound component may only ask for the tenant and environment of its own role tags.
        expect(principalArn).toContain(`role/bosun-${stage}-*-interceptor`);
        expect(condition.StringEquals?.[`aws:RequestTag/${TAG_KEYS.tenant}`]).toBe(tenantVariable);
        expect(condition.StringEquals?.[`aws:RequestTag/${TAG_KEYS.environment}`]).toBe(environmentVariable);
      }
    }
  });
});

describe('the reader and starter roles of the control plane', () => {
  const template = placeholderStage(stage).json('Bosun-dev-Pool');
  const tenantVariable = `\${aws:PrincipalTag/${TAG_KEYS.tenant}}`;

  it('reads objects, partitions and executions of the session tenant only', () => {
    const reader = statementsOfRole(template, `bosun-${stage}-reader`).map((statement) => ({
      ...statement,
      resources: statement.resources.map((resource) =>
        resource
          .replaceAll(tenantVariable, 'hanse')
          .replace(/<GetAtt:DataBucket[A-Za-z0-9]+\.Arn>/g, BUCKET_ARN),
      ),
    }));
    // Tables are named whole; the partition condition is what scopes them, so they are checked apart.
    const withoutTables = reader.filter(
      (statement) => !statement.actions.some((action) => action.startsWith('dynamodb:')),
    );
    for (const other of ['northwind', 'studio', 'hansex']) {
      expect(reaches(withoutTables, other, () => false)).toEqual([]);
    }
    const tables = statementsOfRole(template, `bosun-${stage}-reader`).filter((statement) =>
      statement.actions.some((action) => action.startsWith('dynamodb:')),
    );
    expect(tables).toHaveLength(1);
    expect(tables[0]?.conditions['ForAllValues:StringLike']?.['dynamodb:LeadingKeys']).toBe(
      `${tenantVariable}#*`,
    );
    expect(tables[0]?.actions.sort()).toEqual(['dynamodb:GetItem', 'dynamodb:Query']);
  });

  it('starts, stops and redrives executions of the session tenant and environment only', () => {
    const environmentVariable = `\${aws:PrincipalTag/${TAG_KEYS.environment}}`;
    const asSession = (tenant: string, environment: string) =>
      statementsOfRole(template, `bosun-${stage}-starter`).map((statement) => ({
        ...statement,
        resources: statement.resources.map((resource) =>
          resource
            .replaceAll(tenantVariable, tenant)
            .replaceAll(environmentVariable, environment)
            .replace(/<GetAtt:DataBucket[A-Za-z0-9]+\.Arn>/g, BUCKET_ARN),
        ),
      }));
    const starter = asSession('hanse', 'test');
    for (const other of ['northwind', 'studio', 'hansex']) {
      expect(reaches(starter, other, () => false)).toEqual([]);
    }
    // Within the tenant, a session for test reaches no prod execution or state machine.
    const prod = ownedBy('hanse').filter((resource) =>
      /:(stateMachine|execution):[^:]*-prod-/.test(resource),
    );
    expect(prod.length).toBeGreaterThan(0);
    for (const statement of starter.filter((candidate) =>
      candidate.actions.some((a) => a.startsWith('states:')),
    )) {
      if (statement.resources.includes('*')) continue;
      for (const resource of statement.resources) {
        expect(
          prod.filter((target) => iamPatternMatches(resource, target)),
          resource,
        ).toEqual([]);
      }
    }
  });

  it('refuses a starter or reader session that does not carry its tenant tags', () => {
    const trust = (name: string) => {
      const [, role] =
        resourcesOfType(template, 'AWS::IAM::Role').find(
          ([, candidate]) => candidate.Properties?.RoleName === `bosun-${stage}-${name}`,
        ) ?? [];
      return property<{ Statement: { Condition?: Record<string, Record<string, string>> }[] }>(
        role,
        'AssumeRolePolicyDocument',
      ).Statement.flatMap((statement) => Object.entries(statement.Condition?.Null ?? {}));
    };
    expect(trust('starter')).toEqual(
      expect.arrayContaining([
        [`aws:RequestTag/${TAG_KEYS.tenant}`, 'false'],
        [`aws:RequestTag/${TAG_KEYS.environment}`, 'false'],
      ]),
    );
    expect(trust('reader')).toEqual(expect.arrayContaining([[`aws:RequestTag/${TAG_KEYS.tenant}`, 'false']]));
  });

  it('writes trigger payloads under the session tenant and environment only', () => {
    const writes = statementsOfRole(template, `bosun-${stage}-starter`).filter((statement) =>
      statement.actions.includes('s3:PutObject'),
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]?.resources[0]).toContain(
      `/${tenantVariable}/\${aws:PrincipalTag/${TAG_KEYS.environment}}/payloads/*`,
    );
  });
});

describe('cross-account isolation', () => {
  it('holds in a three-account stage as well', () => {
    const synth = synthesize('demo', {
      BOSUN_ACCOUNT_CELL: '111111111111',
      BOSUN_ACCOUNT_POOL: ACCOUNT,
      BOSUN_ACCOUNT_SANDBOX: '333333333333',
    });
    // Placeholder pool account, real-looking others: the tenant stacks build without a tms target.
    expect(synth.loaded.synthOnly.length).toBeGreaterThan(0);
    const template = synth.json('Bosun-demo-Tenant-hanse');
    const pulls = identity(template).filter((statement) => statement.actions.includes('ecr:BatchGetImage'));
    for (const pull of pulls) {
      expect(pull.resources).toEqual(['arn:aws:ecr:us-east-1:111111111111:repository/bosun-demo/agent-host']);
    }
  });
});
