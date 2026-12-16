import { SANDBOX_TMS_ENV } from '@bosun/contracts';
import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { placeholderStage, property, render, resourcesOfType, statements } from './helpers.ts';

const synth = placeholderStage('dev');

describe('Web stack', () => {
  const template = synth.template('Bosun-dev-Web');
  const json = synth.json('Bosun-dev-Web');

  it('serves a private bucket through origin access control', () => {
    template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
    for (const [, bucket] of resourcesOfType(json, 'AWS::S3::Bucket')) {
      expect(bucket.Properties?.PublicAccessBlockConfiguration).toEqual({
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      });
    }
    const reads = statements(json).filter((statement) => statement.actions.includes('s3:GetObject'));
    expect(reads).toHaveLength(1);
    expect(reads[0]?.raw.Principal).toEqual({ Service: 'cloudfront.amazonaws.com' });
    expect(reads[0]?.conditions.StringEquals).toHaveProperty('AWS:SourceArn');
  });

  it('forwards /api/* and /hooks/* to the load balancer without caching, over HTTPS only', () => {
    const [[, distribution] = []] = resourcesOfType(json, 'AWS::CloudFront::Distribution');
    const config = property<{
      CacheBehaviors: {
        PathPattern: string;
        ViewerProtocolPolicy: string;
        AllowedMethods: string[];
        TargetOriginId: string;
      }[];
      Origins: { Id: string; VpcOriginConfig?: unknown; S3OriginConfig?: unknown }[];
      DefaultCacheBehavior: {
        ViewerProtocolPolicy: string;
        FunctionAssociations: unknown[];
        ResponseHeadersPolicyId: unknown;
      };
      Logging: unknown;
    }>(distribution, 'DistributionConfig');
    expect(config.CacheBehaviors.map((behavior) => behavior.PathPattern).sort()).toEqual([
      '/api/*',
      '/hooks/*',
    ]);
    for (const behavior of config.CacheBehaviors) {
      expect(behavior.ViewerProtocolPolicy).toBe('https-only');
      expect(behavior.AllowedMethods).toContain('POST');
      const origin = config.Origins.find((candidate) => candidate.Id === behavior.TargetOriginId);
      expect(origin?.VpcOriginConfig).toBeDefined();
    }
    expect(config.DefaultCacheBehavior.ViewerProtocolPolicy).toBe('redirect-to-https');
    expect(config.DefaultCacheBehavior.FunctionAssociations).toHaveLength(1);
    expect(config.DefaultCacheBehavior.ResponseHeadersPolicyId).toBeDefined();
    expect(config.Logging).toBeDefined();
  });

  it('sets the security headers', () => {
    template.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: {
        SecurityHeadersConfig: {
          StrictTransportSecurity: Match.objectLike({ IncludeSubdomains: true, Override: true }),
          ContentTypeOptions: { Override: true },
          FrameOptions: { FrameOption: 'DENY', Override: true },
          ContentSecurityPolicy: Match.objectLike({ Override: true }),
        },
      },
    });
  });

  it('falls back to index.html for application routes only', () => {
    const [[, fn] = []] = resourcesOfType(json, 'AWS::CloudFront::Function');
    const code = String(fn?.Properties?.FunctionCode);
    expect(code).toContain("request.uri = '/index.html'");
    expect(code).toContain('/architecture/index.html');
    // Evaluate the function the way CloudFront would.
    const handler = new Function(`${code}; return handler;`)() as (event: { request: { uri: string } }) => {
      uri: string;
    };
    const rewrite = (uri: string) => handler({ request: { uri } }).uri;
    expect(rewrite('/workflows/abc/runs')).toBe('/index.html');
    expect(rewrite('/')).toBe('/index.html');
    expect(rewrite('/assets/app-1a2b.js')).toBe('/assets/app-1a2b.js');
    expect(rewrite('/architecture')).toBe('/architecture/index.html');
    expect(rewrite('/architecture/icons/lambda.svg')).toBe('/architecture/icons/lambda.svg');
  });
});

describe('Build stack', () => {
  const template = synth.template('Bosun-dev-Build');
  const json = synth.json('Bosun-dev-Build');

  it('has two repositories with immutable tags, scan on push and the last ten images', () => {
    const repositories = resourcesOfType(json, 'AWS::ECR::Repository');
    expect(repositories.map(([, repository]) => repository.Properties?.RepositoryName).sort()).toEqual([
      'bosun-dev/agent-host',
      'bosun-dev/control-plane',
    ]);
    for (const [, repository] of repositories) {
      expect(repository.Properties?.ImageTagMutability).toBe('IMMUTABLE');
      expect(repository.Properties?.ImageScanningConfiguration).toEqual({ ScanOnPush: true });
      const lifecycle = JSON.parse(
        String(property<{ LifecyclePolicyText: string }>(repository, 'LifecyclePolicy').LifecyclePolicyText),
      ) as { rules: { selection: { countType: string; countNumber: number } }[] };
      expect(lifecycle.rules[0]?.selection).toMatchObject({
        countType: 'imageCountMoreThan',
        countNumber: 10,
      });
    }
  });

  it('builds on ARM64 from an S3 source archive', () => {
    template.hasResourceProperties('AWS::CodeBuild::Project', {
      Name: 'bosun-dev-images',
      Environment: Match.objectLike({ Type: 'ARM_CONTAINER', PrivilegedMode: true }),
      Source: Match.objectLike({ Type: 'S3' }),
    });
  });

  it('lets the build role push to the two repositories only', () => {
    const push = statements(json).filter((statement) => statement.actions.includes('ecr:PutImage'));
    expect(push).toHaveLength(1);
    expect(push[0]?.resources).toHaveLength(2);
    for (const resource of push[0]?.resources ?? []) expect(resource).toMatch(/^<GetAtt:.*\.Arn>$/);
  });

  it('builds an image only if its immutable tag is not in the repository yet', () => {
    const [[, project] = []] = resourcesOfType(json, 'AWS::CodeBuild::Project');
    const buildSpec = render(property<{ BuildSpec: unknown }>(project, 'Source').BuildSpec);
    for (const image of ['CONTROL_PLANE', 'AGENT_HOST']) {
      expect(buildSpec).toContain(`describe-images --repository-name \\"$${image}_REPOSITORY_NAME\\"`);
      expect(buildSpec).toContain(`docker push \\"$${image}_REPOSITORY:$IMAGE_TAG\\"`);
    }
    // A build that was started without a tag stops before it builds anything.
    expect(buildSpec).toContain('test \\"$IMAGE_TAG\\" != \\"unset\\"');
    const describe = statements(json).filter((statement) => statement.actions.includes('ecr:DescribeImages'));
    expect(describe.length).toBeGreaterThan(0);
    for (const statement of describe) {
      for (const resource of statement.resources) expect(resource).toMatch(/^<GetAtt:.*\.Arn>$/);
    }
  });
});

describe('Sandbox stack', () => {
  const template = synth.template('Bosun-dev-Sandbox');
  const json = synth.json('Bosun-dev-Sandbox');

  it('stores its data in Aurora Serverless v2 with the Data API, scaling to zero in dev', () => {
    template.hasResourceProperties('AWS::RDS::DBCluster', {
      EnableHttpEndpoint: true,
      StorageEncrypted: true,
      ServerlessV2ScalingConfiguration: { MinCapacity: 0, SecondsUntilAutoPause: 300 },
    });
  });

  it('has an identity provider with the tms resource server and its four scopes', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', { UserPoolName: 'bosun-dev-sandbox-idp' });
    const [[, server] = []] = resourcesOfType(json, 'AWS::Cognito::UserPoolResourceServer');
    expect(server?.Properties?.Identifier).toBe('tms');
    expect(
      property<{ ScopeName: string }[]>(server, 'Scopes')
        .map((scope) => scope.ScopeName)
        .sort(),
    ).toEqual(['access', 'admin', 'dataset.hanse', 'dataset.northwind']);
  });

  it('gives each machine client exactly one dataset scope, and admin to the admin client only', () => {
    const clients = Object.fromEntries(
      resourcesOfType(json, 'AWS::Cognito::UserPoolClient').map(([, client]) => [
        String(client.Properties?.ClientName),
        client.Properties as {
          AllowedOAuthFlows: string[];
          AllowedOAuthScopes: unknown[];
          GenerateSecret: boolean;
        },
      ]),
    );
    expect(Object.keys(clients).sort()).toEqual([
      'bosun-dev-sandbox-tms-admin',
      'bosun-dev-sandbox-tms-hanse',
      'bosun-dev-sandbox-tms-northwind',
    ]);
    for (const [name, client] of Object.entries(clients)) {
      expect(client.AllowedOAuthFlows).toEqual(['client_credentials']);
      expect(client.GenerateSecret).toBe(true);
      const scopes = client.AllowedOAuthScopes.map(render).map((scope) =>
        scope.replace(/^<Ref:[^>]+>\//, 'tms/'),
      );
      expect(scopes.filter((scope) => scope.startsWith('tms/dataset.'))).toHaveLength(1);
      expect(scopes).toContain('tms/access');
      expect(scopes.includes('tms/admin')).toBe(name.endsWith('-admin'));
    }
    expect(clients['bosun-dev-sandbox-tms-northwind']?.AllowedOAuthScopes.map(render).join(' ')).toContain(
      'dataset.northwind',
    );
  });

  it('puts a JWT authorizer on the only route of the HTTP API', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Authorizer', { AuthorizerType: 'JWT' });
    const routes = resourcesOfType(json, 'AWS::ApiGatewayV2::Route');
    expect(routes).toHaveLength(1);
    expect(routes[0]?.[1].Properties).toMatchObject({ RouteKey: '$default', AuthorizationType: 'JWT' });
    template.hasResourceProperties('AWS::ApiGatewayV2::Integration', { PayloadFormatVersion: '2.0' });
  });

  it('gives the function the three database variables and the Data API on its own cluster only', () => {
    const [[, fn] = []] = resourcesOfType(json, 'AWS::Lambda::Function');
    const variables = property<{ Variables: Record<string, unknown> }>(fn, 'Environment').Variables;
    expect(Object.keys(variables).sort()).toEqual(Object.values(SANDBOX_TMS_ENV).sort());
    expect(fn?.Properties).toMatchObject({ Runtime: 'nodejs24.x', Architectures: ['arm64'], Timeout: 29 });
    const dataApi = statements(json).filter((statement) =>
      statement.actions.includes('rds-data:ExecuteStatement'),
    );
    expect(dataApi).toHaveLength(1);
    expect(dataApi[0]?.actions.sort()).toEqual([
      'rds-data:BeginTransaction',
      'rds-data:CommitTransaction',
      'rds-data:ExecuteStatement',
      'rds-data:RollbackTransaction',
    ]);
    expect(dataApi[0]?.resources).toHaveLength(1);
    expect(dataApi[0]?.resources[0]).not.toContain('*');
  });
});
