import {
  AGENT_HOST_ENV,
  AgentHostEnvSchema,
  ENVIRONMENTS,
  INTERCEPTOR_ENV,
  InterceptorEnvSchema,
  LANES,
  laneClientName,
  laneClientSecretName,
  TenantIdSchema,
  tenantParameterName,
} from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import { loadPolicyPack, policyApplies } from '../lib/policy-pack.ts';
import { tmsOpenApiDocument } from '../lib/tenant-stack.ts';
import {
  placeholderStage,
  property,
  render,
  resourcesOfType,
  statementsOfRole,
  synthesize,
} from './helpers.ts';

const synth = placeholderStage('dev');
const stage = 'dev';

describe.each(['hanse', 'northwind', 'studio'])('Tenant stack of %s', (tenant) => {
  const tenantId = TenantIdSchema.parse(tenant);
  const template = synth.template(`Bosun-dev-Tenant-${tenant}`);
  const json = synth.json(`Bosun-dev-Tenant-${tenant}`);
  const gateways = resourcesOfType(json, 'AWS::BedrockAgentCore::Gateway');
  const hasTms = tenant !== 'studio';

  it('has one MCP gateway per environment with a custom JWT authorizer of the lane user pool', () => {
    expect(gateways.map(([, gateway]) => gateway.Properties?.Name).sort()).toEqual([
      `bosun-dev-${tenant}-prod`,
      `bosun-dev-${tenant}-test`,
    ]);
    for (const [, gateway] of gateways) {
      expect(gateway.Properties).toMatchObject({ ProtocolType: 'MCP', AuthorizerType: 'CUSTOM_JWT' });
      const authorizer = property<{
        CustomJWTAuthorizer: { DiscoveryUrl: unknown; AllowedClients: unknown[]; AllowedScopes: string[] };
      }>(gateway, 'AuthorizerConfiguration').CustomJWTAuthorizer;
      expect(render(authorizer.DiscoveryUrl)).toMatch(
        /^https:\/\/cognito-idp\.us-east-1\.amazonaws\.com\/<Ref:LanePool[A-Z0-9]+>\/\.well-known\/openid-configuration$/,
      );
      expect(authorizer.AllowedClients).toHaveLength(3);
      expect(authorizer.AllowedScopes).toEqual([
        'bosun-gateway/lane.agent',
        'bosun-gateway/lane.step',
        'bosun-gateway/lane.approved',
      ]);
    }
  });

  it('admits only the lane clients of the same environment at each gateway', () => {
    for (const [, gateway] of gateways) {
      const environment = String(gateway.Properties?.Name).endsWith('-test') ? 'test' : 'prod';
      const authorizer = property<{ CustomJWTAuthorizer: { AllowedClients: unknown[] } }>(
        gateway,
        'AuthorizerConfiguration',
      ).CustomJWTAuthorizer;
      const names = authorizer.AllowedClients.map((client) => {
        const id = render(client).replace(/^<Ref:|>$/g, '');
        return json.Resources[id]?.Properties?.ClientName;
      });
      expect(names.sort()).toEqual(
        LANES.map((lane) => laneClientName(stage, tenantId, environment, lane)).sort(),
      );
    }
  });

  it('attaches a policy engine in ENFORCE mode and both interceptors with request headers', () => {
    template.resourceCountIs('AWS::BedrockAgentCore::PolicyEngine', 2);
    for (const [, gateway] of gateways) {
      const engine = property<{ Arn: unknown; Mode: string }>(gateway, 'PolicyEngineConfiguration');
      expect(engine.Mode).toBe('ENFORCE');
      expect(render(engine.Arn)).toMatch(/^<GetAtt:.*PolicyEngine.*\.PolicyEngineArn>$/);

      const interceptors = property<
        {
          InterceptionPoints: string[];
          InputConfiguration: { PassRequestHeaders: boolean };
          Interceptor: { Lambda: { Arn: unknown } };
        }[]
      >(gateway, 'InterceptorConfigurations');
      expect(interceptors.map((interceptor) => interceptor.InterceptionPoints)).toEqual([
        ['REQUEST'],
        ['RESPONSE'],
      ]);
      for (const interceptor of interceptors) {
        expect(interceptor.InputConfiguration.PassRequestHeaders).toBe(true);
        const id = render(interceptor.Interceptor.Lambda.Arn).replace(/^<GetAtt:|\.Arn>$/g, '');
        const fn = json.Resources[id];
        const point = interceptor.InterceptionPoints[0]?.toLowerCase();
        expect(String(fn?.Properties?.FunctionName)).toBe(`${gateway.Properties?.Name}-interceptor-${point}`);
      }
    }
  });

  it('sets the tenant and the environment on each interceptor pair, and the rest of the parsed environment', () => {
    const functions = resourcesOfType(json, 'AWS::Lambda::Function').filter(([, fn]) =>
      String(fn.Properties?.FunctionName).includes('-interceptor-'),
    );
    expect(functions).toHaveLength(4);
    const known = new Set<string>(Object.values(INTERCEPTOR_ENV));
    const required = Object.entries(InterceptorEnvSchema.shape)
      .filter(([, schema]) => !schema.safeParse(undefined).success)
      .map(([name]) => name)
      .filter((name) => name !== INTERCEPTOR_ENV.AWS_REGION);
    for (const [, fn] of functions) {
      const variables = property<{ Variables: Record<string, unknown> }>(fn, 'Environment').Variables;
      const environment = String(fn.Properties?.FunctionName).includes('-test-') ? 'test' : 'prod';
      expect(variables[INTERCEPTOR_ENV.BOSUN_TENANT_ID]).toBe(tenant);
      expect(variables[INTERCEPTOR_ENV.BOSUN_ENVIRONMENT]).toBe(environment);
      expect(variables[INTERCEPTOR_ENV.LEDGER_TABLE]).toBe(`bosun-dev-ledger-${environment}`);
      expect(variables[INTERCEPTOR_ENV.TOKEN_ISSUER]).toBe('bosun-dev');
      expect(Object.keys(variables).filter((name) => !known.has(name))).toEqual([]);
      expect(required.filter((name) => !(name in variables))).toEqual([]);
      expect(fn.Properties).toMatchObject({ Runtime: 'nodejs24.x', Architectures: ['arm64'] });
    }
  });

  it('has a lane user pool with the bosun-gateway resource server and three machine clients per environment', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', { UserPoolName: `bosun-dev-${tenant}-lanes` });
    const [[, server] = []] = resourcesOfType(json, 'AWS::Cognito::UserPoolResourceServer');
    expect(server?.Properties?.Identifier).toBe('bosun-gateway');
    expect(property<{ ScopeName: string }[]>(server, 'Scopes').map((scope) => scope.ScopeName)).toEqual([
      'lane.agent',
      'lane.step',
      'lane.approved',
    ]);
    const clients = resourcesOfType(json, 'AWS::Cognito::UserPoolClient');
    expect(clients).toHaveLength(6);
    for (const environment of ENVIRONMENTS) {
      for (const lane of LANES) {
        const [, client] =
          clients.find(
            ([, candidate]) =>
              candidate.Properties?.ClientName === laneClientName(stage, tenantId, environment, lane),
          ) ?? [];
        expect(client?.Properties).toMatchObject({
          GenerateSecret: true,
          AllowedOAuthFlows: ['client_credentials'],
          AccessTokenValidity: 15,
        });
        const scopes = property<unknown[]>(client, 'AllowedOAuthScopes').map(render);
        expect(scopes).toHaveLength(1);
        expect(scopes[0]).toMatch(new RegExp(`/lane\\.${lane}$`));
      }
    }
  });

  it('stores each lane client secret under the contract name, without the secret in the template', () => {
    const secrets = resourcesOfType(json, 'AWS::SecretsManager::Secret');
    const names = secrets.map(([, secret]) => secret.Properties?.Name).sort();
    const expected = ENVIRONMENTS.flatMap((environment) =>
      LANES.map((lane) => laneClientSecretName(stage, tenantId, environment, lane)),
    ).sort();
    expect(names).toEqual(expected);
    for (const [, secret] of secrets) {
      const value = render(secret.Properties?.SecretString);
      expect(value).toMatch(/"clientSecret":"<GetAtt:LanePoolClient[A-Za-z0-9]+\.ClientSecret>"/);
    }
  });

  it('writes the tenant parameters that CloudFormation knows', () => {
    const names = resourcesOfType(json, 'AWS::SSM::Parameter').map(
      ([, parameter]) => parameter.Properties?.Name,
    );
    const expected = ENVIRONMENTS.flatMap((environment) =>
      (
        [
          'gateway-url',
          'gateway-arn',
          'policy-engine-arn',
          'lane-token-endpoint',
          'agent-runtime-arn',
        ] as const
      ).map((parameter) => tenantParameterName(stage, tenantId, environment, parameter)),
    );
    expect(names.sort()).toEqual(expected.sort());
  });

  it(
    hasTms
      ? 'connects the sandbox TMS as an OpenAPI target with OAuth client credentials'
      : 'has no tms target',
    () => {
      const targets = resourcesOfType(json, 'AWS::BedrockAgentCore::GatewayTarget');
      if (!hasTms) {
        expect(targets).toHaveLength(0);
        template.resourceCountIs('AWS::BedrockAgentCore::OAuth2CredentialProvider', 0);
        return;
      }
      expect(targets).toHaveLength(2);
      for (const [, target] of targets) {
        expect(target.Properties?.Name).toBe('tms');
        const [credentials] = property<
          {
            CredentialProviderType: string;
            CredentialProvider: { OauthCredentialProvider: { GrantType: string; Scopes: string[] } };
          }[]
        >(target, 'CredentialProviderConfigurations');
        expect(credentials?.CredentialProviderType).toBe('OAUTH');
        expect(credentials?.CredentialProvider.OauthCredentialProvider).toMatchObject({
          GrantType: 'CLIENT_CREDENTIALS',
          Scopes: ['tms/access', `tms/dataset.${tenant}`],
        });
        const payload = render(
          property<{ Mcp: { OpenApiSchema: { InlinePayload: unknown } } }>(target, 'TargetConfiguration').Mcp
            .OpenApiSchema.InlinePayload,
        );
        expect(payload).not.toContain('.invalid');
        expect(payload).not.toContain('securitySchemes');
        expect(payload).toContain('"operationId":"postCharge"');
        expect(payload).toMatch(
          /"servers":\[\{"url":"https:\/\/<Output:Bosun-dev-Sandbox\.[A-Za-z0-9]+>\.execute-api\.us-east-1\.amazonaws\.com"\}\]/,
        );
      }
      for (const [, provider] of resourcesOfType(json, 'AWS::BedrockAgentCore::OAuth2CredentialProvider')) {
        const config = property<{
          CustomOauth2ProviderConfig: {
            ClientSecretSource: string;
            ClientSecret?: unknown;
            ClientSecretConfig: { JsonKey: string };
          };
        }>(provider, 'Oauth2ProviderConfigInput').CustomOauth2ProviderConfig;
        // The secret is referenced, never copied into the template.
        expect(config.ClientSecret).toBeUndefined();
        expect(config.ClientSecretSource).toBe('EXTERNAL');
        expect(config.ClientSecretConfig.JsonKey).toBe('clientSecret');
      }
    },
  );

  it('loads the baseline and the permits of the pack that apply to its targets, each bound to its own gateway', () => {
    const pack = loadPolicyPack();
    const targets = new Set(hasTms ? ['tms'] : []);
    const applicable = pack.policies.filter((policy) => policyApplies(policy, targets));
    const policies = resourcesOfType(json, 'AWS::BedrockAgentCore::Policy');
    expect(policies).toHaveLength(applicable.length * 2);
    expect(new Set(policies.map(([, policy]) => policy.Properties?.Name))).toEqual(
      new Set(applicable.map((policy) => policy.id)),
    );
    for (const [, policy] of policies) {
      const definition = property<{ Cedar: { Statement: unknown } }>(policy, 'Definition');
      const statement = render(definition.Cedar.Statement);
      expect(statement).not.toContain('{{');
      expect(statement).toMatch(/AgentCore::Gateway::"<GetAtt:(test|prod)Gateway[A-Z0-9]+\.GatewayArn>"/);
      expect(policy.Properties?.ValidationMode).toBe('FAIL_ON_ANY_FINDINGS');
      // A policy of the test engine names the test gateway, and the same for prod.
      const environment = render(policy.Properties?.PolicyEngineId).includes('<GetAtt:test')
        ? 'test'
        : 'prod';
      expect(statement).toContain(`<GetAtt:${environment}Gateway`);
    }
    expect(applicable.some((policy) => policy.id === 'baseline_lane_required')).toBe(true);
    expect(
      applicable.some((policy) => policy.targets.includes('slack') || policy.targets.includes('mail')),
    ).toBe(false);
  });

  it('creates the policies after the targets and one after another', () => {
    const policies = resourcesOfType(json, 'AWS::BedrockAgentCore::Policy');
    const targetIds = resourcesOfType(json, 'AWS::BedrockAgentCore::GatewayTarget').map(([id]) => id);
    const withoutPredecessor = policies.filter(([, policy]) => {
      const dependsOn = [policy.DependsOn ?? []].flat();
      return !dependsOn.some((id) => json.Resources[id]?.Type === 'AWS::BedrockAgentCore::Policy');
    });
    // One chain per environment: exactly one policy in each has no predecessor.
    expect(withoutPredecessor).toHaveLength(2);
    if (hasTms) {
      for (const [, policy] of policies) {
        const dependsOn = [policy.DependsOn ?? []].flat();
        expect(dependsOn.some((id) => targetIds.includes(id))).toBe(true);
      }
    }
  });

  it('runs an agent host per environment from the image digest, with the environment it parses', () => {
    const runtimes = resourcesOfType(json, 'AWS::BedrockAgentCore::Runtime');
    expect(runtimes.map(([, runtime]) => runtime.Properties?.AgentRuntimeName).sort()).toEqual([
      `bosun_dev_${tenant}_prod_host`,
      `bosun_dev_${tenant}_test_host`,
    ]);
    const known = new Set<string>(Object.values(AGENT_HOST_ENV));
    const required = Object.entries(AgentHostEnvSchema.shape)
      .filter(([, schema]) => !schema.safeParse(undefined).success)
      .map(([name]) => name);
    for (const [, runtime] of runtimes) {
      const artifact = property<{
        ContainerConfiguration: { ContainerUri: string };
      }>(runtime, 'AgentRuntimeArtifact');
      expect(artifact.ContainerConfiguration.ContainerUri).toMatch(
        /^000000000000\.dkr\.ecr\.us-east-1\.amazonaws\.com\/bosun-dev\/agent-host@sha256:[0-9a-f]{64}$/,
      );
      const variables = property<Record<string, unknown>>(runtime, 'EnvironmentVariables');
      const environment = String(runtime.Properties?.AgentRuntimeName).includes('_test_') ? 'test' : 'prod';
      expect(variables[AGENT_HOST_ENV.BOSUN_TENANT_ID]).toBe(tenant);
      expect(variables[AGENT_HOST_ENV.BOSUN_ENVIRONMENT]).toBe(environment);
      expect(variables[AGENT_HOST_ENV.LANE_CLIENT_SECRET_NAME]).toBe(
        `bosun/dev/${tenant}/${environment}/lane/agent`,
      );
      expect(render(variables[AGENT_HOST_ENV.GATEWAY_URL])).toContain(`<GetAtt:${environment}Gateway`);
      // Every model call of the host is screened: both guardrail variables come from the pool stack.
      expect(render(variables[AGENT_HOST_ENV.GUARDRAIL_ID])).toMatch(/Guardrail/);
      expect(render(variables[AGENT_HOST_ENV.GUARDRAIL_VERSION])).toMatch(/GuardrailVersion/);
      expect(Object.keys(variables).filter((name) => !known.has(name))).toEqual([]);
      expect(required.filter((name) => !(name in variables))).toEqual([]);
    }
    const endpoints = resourcesOfType(json, 'AWS::BedrockAgentCore::RuntimeEndpoint');
    expect(endpoints).toHaveLength(2);
    for (const [, endpoint] of endpoints) expect(endpoint.Properties?.Name).toBe('live');
  });

  it('lets an agent host read the agent lane client only', () => {
    for (const environment of ENVIRONMENTS) {
      const secrets = statementsOfRole(json, `bosun-dev-${tenant}-${environment}-agent-host`).filter(
        (statement) => statement.actions.includes('secretsmanager:GetSecretValue'),
      );
      expect(secrets).toHaveLength(1);
      expect(secrets[0]?.resources).toHaveLength(1);
      const id = (secrets[0]?.resources[0] ?? '').replace(/^<Ref:|>$/g, '');
      expect(json.Resources[id]?.Properties?.Name).toBe(`bosun/dev/${tenant}/${environment}/lane/agent`);
    }
  });

  it('lets an agent host apply the pool guardrail, and no other', () => {
    for (const environment of ENVIRONMENTS) {
      const guardrail = statementsOfRole(json, `bosun-dev-${tenant}-${environment}-agent-host`).filter(
        (statement) => statement.actions.includes('bedrock:ApplyGuardrail'),
      );
      expect(guardrail).toHaveLength(1);
      expect(guardrail[0]?.actions).toEqual(['bedrock:ApplyGuardrail']);
      expect(guardrail[0]?.resources).toHaveLength(1);
      expect(render(guardrail[0]?.resources[0])).toMatch(/Guardrail/);
      expect(render(guardrail[0]?.resources[0])).not.toContain('*');
    }
  });

  it('has the persona roles under their contract names', () => {
    const names = resourcesOfType(json, 'AWS::IAM::Role').map(([, role]) => role.Properties?.RoleName);
    expect(names).toContain(`bosun-dev-${tenant}-persona-svc-ocean-import`);
    expect(names).toContain(`bosun-dev-${tenant}-persona-ops-restricted`);
  });
});

describe('optional targets', () => {
  it('adds the slack and mail targets and their permits when the owner has supplied what they need', () => {
    const withTargets = synthesize(
      'dev',
      {},
      { slackTenants: [TenantIdSchema.parse('hanse')], mailFrom: 'notifications@example.com' },
    );
    const hanse = withTargets.json('Bosun-dev-Tenant-hanse');
    const targets = resourcesOfType(hanse, 'AWS::BedrockAgentCore::GatewayTarget').map(
      ([, target]) => target.Properties?.Name,
    );
    expect(targets.sort()).toEqual(['mail', 'mail', 'slack', 'slack', 'tms', 'tms']);
    const policies = resourcesOfType(hanse, 'AWS::BedrockAgentCore::Policy').map(
      ([, policy]) => policy.Properties?.Name,
    );
    expect(policies).toContain('permit_slack_step');
    expect(policies).toContain('permit_mail_step');

    const [, slack] =
      resourcesOfType(hanse, 'AWS::BedrockAgentCore::GatewayTarget').find(
        ([, target]) => target.Properties?.Name === 'slack',
      ) ?? [];
    const payload = JSON.parse(
      String(
        property<{ Mcp: { OpenApiSchema: { InlinePayload: string } } }>(slack, 'TargetConfiguration').Mcp
          .OpenApiSchema.InlinePayload,
      ),
    ) as { paths: Record<string, { post: { operationId: string } }> };
    expect(payload.paths['/chat.postMessage']?.post.operationId).toBe('postMessage');

    const [, mail] =
      resourcesOfType(hanse, 'AWS::BedrockAgentCore::GatewayTarget').find(
        ([, target]) => target.Properties?.Name === 'mail',
      ) ?? [];
    const tools = property<{
      Mcp: { Lambda: { ToolSchema: { InlinePayload: { Name: string }[] } } };
    }>(mail, 'TargetConfiguration').Mcp.Lambda.ToolSchema.InlinePayload;
    expect(tools.map((tool) => tool.Name)).toEqual(['sendEmail']);

    // Northwind has no Slack token: no slack target, and the mail target for everyone.
    const northwind = withTargets.json('Bosun-dev-Tenant-northwind');
    const names = resourcesOfType(northwind, 'AWS::BedrockAgentCore::GatewayTarget').map(
      ([, target]) => target.Properties?.Name,
    );
    expect(names.sort()).toEqual(['mail', 'mail', 'tms', 'tms']);
  });

  it('limits the mail function to sending from the configured address', () => {
    const withMail = synthesize('dev', {}, { mailFrom: 'notifications@example.com' });
    const send = statementsOfRole(
      withMail.json('Bosun-dev-Tenant-hanse'),
      'bosun-dev-hanse-mail-target',
    ).filter((statement) => statement.actions.includes('ses:SendEmail'));
    expect(send).toHaveLength(1);
    expect(send[0]?.conditions.StringEquals).toEqual({ 'ses:FromAddress': 'notifications@example.com' });
    expect([...(send[0]?.resources ?? [])].sort()).toEqual([
      'arn:aws:ses:us-east-1:000000000000:identity/example.com',
      'arn:aws:ses:us-east-1:000000000000:identity/notifications@example.com',
    ]);
  });
});

describe('the OpenAPI document of the tms target', () => {
  it('points at the deployed API and carries no security section', () => {
    const document = tmsOpenApiDocument('https://abc.execute-api.us-east-1.amazonaws.com') as {
      servers: { url: string }[];
      security?: unknown;
      components?: { securitySchemes?: unknown };
      paths: Record<string, Record<string, { operationId: string; security?: unknown }>>;
    };
    expect(document.servers).toEqual([{ url: 'https://abc.execute-api.us-east-1.amazonaws.com' }]);
    expect(document.security).toBeUndefined();
    expect(document.components?.securitySchemes).toBeUndefined();
    const operations = Object.values(document.paths).flatMap((path) => Object.values(path));
    expect(operations.map((operation) => operation.operationId).sort()).toEqual([
      'cancelShipment',
      'correctWeight',
      'createException',
      'findChange',
      'getShipment',
      'listContainerEvents',
      'postCharge',
      'voidCharge',
    ]);
    for (const operation of operations) expect(operation.security).toBeUndefined();
  });
});
