import { readFileSync } from 'node:fs';
import {
  AGENT_HOST_ENV,
  type AgentHostEnvSchema,
  agentRuntimeName,
  cellIssuer,
  DEMO_TOOL_CATALOGUE,
  ENVIRONMENTS,
  type Environment,
  GATEWAY_RESOURCE_SERVER_ID,
  gatewayName,
  INTERCEPTOR_ENV,
  type InterceptorEnvSchema,
  LANE_SCOPES,
  LANES,
  type Lane,
  laneClientName,
  laneClientSecretName,
  laneOAuthScope,
  laneUserPoolName,
  ledgerTableName,
  modelProfileName,
  personaRoleName,
  policyEngineName,
  resourcePrefix,
  roleArn,
  TAG_KEYS,
  type TenantId,
  type TenantParameter,
  type ToolDescriptor,
  tenantParameterName,
} from '@bosun/contracts';
import { CfnOutput, Duration, SecretValue, Stack, type StackProps, Tags } from 'aws-cdk-lib';
import * as bedrock from 'aws-cdk-lib/aws-bedrock';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as kms from 'aws-cdk-lib/aws-kms';
import type * as logs from 'aws-cdk-lib/aws-logs';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import type { z } from 'zod';
import type { SandboxConnection } from './config.ts';
import {
  bedrockModelStatements,
  MODEL_WILDCARD_REASON,
  pinnedModelIds,
  systemInferenceProfileArn,
} from './models.ts';
import {
  AGENT_RUNTIME_ENDPOINT,
  agentHostRoleName,
  cognitoDomainPrefix,
  controlPlaneTaskRoleName,
  ecrRepositoryName,
  gatewayRoleName,
  interceptorFunctionName,
  interceptorRoleName,
  SANDBOX_RESOURCE_SERVER_ID,
  slackTokenSecretName,
} from './names.ts';
import { type PackPolicy, type PolicyPack, policyApplies } from './policy-pack.ts';
import { CLIENT_SECRET_KEYS } from './sandbox-stack.ts';
import {
  acknowledge,
  allowLogging,
  allowTracing,
  bosunFunction,
  type ComponentEnvironment,
  LOG_STREAM_WILDCARD_REASON,
  logGroup,
  NODE24_REASON,
  removalPolicy,
  repoPath,
  type StageProps,
  XRAY_WILDCARD_REASON,
} from './shared.ts';

/** What a tenant slice takes from the baseline of its pool account. */
export interface PoolBaseline {
  readonly dataBucket: s3.IBucket;
  readonly dataKey: kms.IKey;
  readonly tenantSessionRole: iam.IRole;
  readonly interceptorLogGroup: logs.ILogGroup;
  readonly agentHostLogGroup: logs.ILogGroup;
  readonly guardrail: { readonly id: string; readonly arn: string; readonly version: string };
}

export interface TenantStackProps extends StackProps, StageProps {
  readonly tenantId: TenantId;
  readonly pool: PoolBaseline;
  /** `sha256:…` of the agent-host image in the cell account's repository (D-016). */
  readonly agentHostImageDigest: string;
  /** Base64 DER public keys of the cell's signing keys. */
  readonly runContextPublicKey: string;
  readonly approvalPublicKey: string;
  /** The sandbox TMS. Undefined: no tenant gets a `tms` target. */
  readonly sandbox: SandboxConnection | undefined;
  /** A verified Amazon SES identity. Undefined: no `mail` target. */
  readonly mailFrom: string | undefined;
  /** True once the owner has stored this tenant's Slack bot token (`slackTokenSecretName`). */
  readonly slack: boolean;
  /** The baseline and permit policies to load into each engine. */
  readonly pack: PolicyPack;
}

/** An ARN in the stack's own account and Region, as a literal string (the partition is always `aws` here). */
function localArn(stack: Stack, service: string, resource: string): string {
  return `arn:aws:${service}:${stack.region}:${stack.account}:${resource}`;
}

/** Key of the bot token in the Slack secret: `{ "token": "xoxb-…" }`. */
export const SLACK_SECRET_KEY = 'token';
/** Keys of a lane client secret. The executor and the agent host read both. */
export const LANE_SECRET_KEYS = CLIENT_SECRET_KEYS;

const descriptor = (mcpName: string): ToolDescriptor => {
  const found = DEMO_TOOL_CATALOGUE.find((tool) => tool.mcpName === mcpName);
  if (found === undefined) throw new Error(`The tool catalogue has no "${mcpName}".`);
  return found;
};

/** A JSON Schema from the catalogue without the `$schema` keyword, which OpenAPI 3.0 does not know. */
function withoutDialect(schema: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { $schema: _dialect, ...rest } = schema;
  return rest;
}

/**
 * The subset of JSON Schema a Lambda target's tool definition accepts: type, description, properties,
 * required, items. Lengths and formats are checked by the request interceptor (against the catalogue's
 * full schema) and again by the target itself.
 */
function toolSchema(schema: unknown): agentcore.CfnGatewayTarget.SchemaDefinitionProperty {
  if (typeof schema !== 'object' || schema === null) throw new Error('A tool schema must be an object.');
  const node = schema as Readonly<Record<string, unknown>>;
  if (typeof node.type !== 'string') throw new Error('A tool schema node needs a "type".');
  const properties =
    typeof node.properties === 'object' && node.properties !== null
      ? Object.fromEntries(Object.entries(node.properties).map(([name, value]) => [name, toolSchema(value)]))
      : undefined;
  return {
    type: node.type,
    ...(typeof node.description === 'string' ? { description: node.description } : {}),
    ...(properties === undefined ? {} : { properties }),
    ...(Array.isArray(node.required) ? { required: node.required.map(String) } : {}),
    ...(node.items === undefined ? {} : { items: toolSchema(node.items) }),
  };
}

/**
 * The sandbox TMS's OpenAPI document as a gateway target takes it: the server URL is the deployed API, and
 * the document's own security section is removed, because OpenAPI targets do not support spec-level
 * security schemes; the target's credential provider configuration carries the OAuth setup instead.
 */
export function tmsOpenApiDocument(apiUrl: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(repoPath('services/sandbox-tms/openapi.json'), 'utf8'));
  if (typeof parsed !== 'object' || parsed === null) throw new Error('openapi.json is not an object.');
  const { security: _security, components, ...document } = parsed as Record<string, unknown>;
  const remaining: Record<string, unknown> =
    typeof components === 'object' && components !== null ? { ...components } : {};
  delete remaining.securitySchemes;
  return {
    ...document,
    servers: [{ url: apiUrl }],
    ...(Object.keys(remaining).length > 0 ? { components: remaining } : {}),
  };
}

/** `chat.postMessage` of the Slack Web API as the one tool `postMessage`, with the catalogue's arguments. */
function slackOpenApiDocument(): Record<string, unknown> {
  const tool = descriptor('slack___postMessage');
  return {
    openapi: '3.0.3',
    info: { title: 'Slack Web API (subset)', version: '1.0.0' },
    servers: [{ url: 'https://slack.com/api' }],
    paths: {
      '/chat.postMessage': {
        post: {
          operationId: tool.tool,
          description: tool.description,
          requestBody: {
            required: true,
            content: { 'application/json': { schema: withoutDialect(tool.inputSchema) } },
          },
          responses: {
            '200': {
              description: 'Slack answers 200 for success and for failure; `ok` tells which.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      ok: { type: 'boolean' },
                      error: { type: 'string' },
                      channel: { type: 'string' },
                      ts: { type: 'string' },
                    },
                    required: ['ok'],
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

/**
 * One tenant's slice of a pool account (§6.10): for each of its environments a gateway with its policy
 * engine, interceptors and targets, the agent host, the lane clients, and an application inference profile
 * per model; and for the tenant the lane user pool and the persona roles.
 *
 * Every role here is the tenant's own. Its policy names this tenant's resources by name; nothing in it is
 * a pattern that another tenant's name could match (the isolation tests check each statement).
 */
export class TenantStack extends Stack {
  constructor(scope: Construct, id: string, props: TenantStackProps) {
    super(scope, id, props);
    const { config, settings, tenantId, pool } = props;
    const stage = config.stage;
    const cellAccount = config.accounts.cell;
    const arn = (service: string, resource: string) => localArn(this, service, resource);
    const agentcoreArn = (resource: string) => arn('bedrock-agentcore', resource);

    // The tenant tag on every resource of the slice. On a role it is also a principal tag: the
    // tenant-session role's trust policy compares it with the session tag an interceptor asks for.
    Tags.of(this).add(TAG_KEYS.tenant, tenantId);

    // --- Lane user pool: issues the gateway's inbound tokens ----------------------------------------

    const lanePool = new cognito.UserPool(this, 'LanePool', {
      userPoolName: laneUserPoolName(stage, tenantId),
      selfSignUpEnabled: false,
      // No users, only machine clients. A user created by mistake still needs a strong password and a
      // second factor, and could get no lane scope: scopes are granted to clients, not to users.
      mfa: cognito.Mfa.REQUIRED,
      mfaSecondFactor: { otp: true, sms: false },
      passwordPolicy: {
        minLength: 16,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      accountRecovery: cognito.AccountRecovery.NONE,
      removalPolicy: removalPolicy(settings),
    });
    acknowledge(
      lanePool,
      'AwsSolutions-COG8',
      'Threat protection (the Plus feature plan) watches user sign-ins. This pool issues client-credentials tokens to the three lane clients of each environment and has no users.',
    );
    const domainPrefix = cognitoDomainPrefix(stage, `${tenantId}-lanes`, this.account);
    lanePool.addDomain('Domain', { cognitoDomain: { domainPrefix } });
    const tokenEndpoint = `https://${domainPrefix}.auth.${this.region}.amazoncognito.com/oauth2/token`;
    const discoveryUrl = `https://cognito-idp.${this.region}.amazonaws.com/${lanePool.userPoolId}/.well-known/openid-configuration`;

    const laneScopes = Object.fromEntries(
      LANES.map((lane) => [
        lane,
        new cognito.ResourceServerScope({
          scopeName: LANE_SCOPES[lane],
          scopeDescription: `Calls the gateway in the ${lane} lane.`,
        }),
      ]),
    ) as Record<Lane, cognito.ResourceServerScope>;
    const resourceServer = lanePool.addResourceServer('GatewayResourceServer', {
      identifier: GATEWAY_RESOURCE_SERVER_ID,
      userPoolResourceServerName: 'Bosun gateway lanes',
      scopes: LANES.map((lane) => laneScopes[lane]),
    });

    // --- Persona roles ------------------------------------------------------------------------------
    //
    // Context queries are signed with the role of the persona a workflow runs as, so the data layer
    // filters what an agent can read (§6.7). This tenant's agent hosts can assume one, and so can the control
    // plane, for the context explorer, where a person asks as a persona (demo stage 3).
    const agentHostRoleArns = ENVIRONMENTS.map((environment) =>
      roleArn(this.account, agentHostRoleName(stage, tenantId, environment)),
    );
    const personaRoles = settings.personas.map((persona) => {
      const role = new iam.Role(this, `Persona-${persona}`, {
        roleName: personaRoleName(stage, tenantId, persona),
        description: `Persona "${persona}" of tenant ${tenantId}: signs context queries.`,
        maxSessionDuration: Duration.hours(1),
        assumedBy: new iam.AccountPrincipal(this.account).withConditions({
          ArnEquals: { 'aws:PrincipalArn': agentHostRoleArns },
        }),
      });
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'QueryOwnAgentContexts',
          actions: [
            'context:GetAgentContext',
            'context:SearchAgentContext',
            'context:TraverseAgentContext',
            'context:AgenticRetrieve',
            'context:AgenticRetrieveStream',
            'context:ExecuteSql',
          ],
          // Agent Contexts are created at run time with generated ids (D-011); the tenant tag that the
          // deployer writes on each one is what limits this grant.
          resources: [arn('context', '*')],
          conditions: { StringEquals: { [`aws:ResourceTag/${TAG_KEYS.tenant}`]: tenantId } },
        }),
      );
      role.assumeRolePolicy?.addStatements(
        new iam.PolicyStatement({
          sid: 'ControlPlaneContextExplorer',
          actions: ['sts:AssumeRole'],
          principals: [new iam.AccountPrincipal(cellAccount)],
          conditions: {
            ArnEquals: { 'aws:PrincipalArn': roleArn(cellAccount, controlPlaneTaskRoleName(stage)) },
          },
        }),
      );
      acknowledge(
        role,
        'AwsSolutions-IAM5',
        `Agent Contexts have generated ids and no CloudFormation type, so the resource cannot be named. The grant is limited to this account and Region and, by condition, to resources tagged ${TAG_KEYS.tenant}=${tenantId}.`,
      );
      return role;
    });

    // --- Mail target function (one per tenant, used by both environments) ---------------------------

    const mailFunction = props.mailFrom === undefined ? undefined : this.mailTarget(props.mailFrom, props);

    // --- Per environment ----------------------------------------------------------------------------

    for (const environment of ENVIRONMENTS) {
      const slice = new Construct(this, environment);
      Tags.of(slice).add(TAG_KEYS.environment, environment);
      const gatewayNameValue = gatewayName(stage, tenantId, environment);
      const engineName = policyEngineName(stage, tenantId, environment);
      const runtimeName = agentRuntimeName(stage, tenantId, environment);
      // AgentCore appends a generated suffix to a name to form the resource id.
      const gatewayArnPattern = agentcoreArn(`gateway/${gatewayNameValue}-*`);

      // Lane clients and their secrets.
      const laneClients = Object.fromEntries(
        LANES.map((lane) => {
          const client = lanePool.addClient(`Client-${environment}-${lane}`, {
            userPoolClientName: laneClientName(stage, tenantId, environment, lane),
            generateSecret: true,
            authFlows: {},
            oAuth: {
              flows: { clientCredentials: true },
              // Exactly one lane per client: `laneFromScopeClaim` refuses a token with two.
              scopes: [cognito.OAuthScope.resourceServer(resourceServer, laneScopes[lane])],
            },
            // "Tokens live minutes" (§9.3). Twenty, because one token must outlive the longest agent session:
            // a 900 s step plus the 60 s the executor adds to its run context, plus the host's 60 s margin.
            // The host refuses a token that cannot last the session rather than lose it halfway.
            accessTokenValidity: Duration.minutes(20),
            enableTokenRevocation: true,
          });
          const cfnClient = client.node.defaultChild;
          if (!(cfnClient instanceof cognito.CfnUserPoolClient))
            throw new Error('Expected a CfnUserPoolClient.');
          const secret = new secretsmanager.Secret(slice, `LaneSecret-${lane}`, {
            secretName: laneClientSecretName(stage, tenantId, environment, lane),
            description: `Client id and secret of the ${lane} lane of ${tenantId}/${environment}.`,
            secretObjectValue: {
              [LANE_SECRET_KEYS.clientId]: SecretValue.unsafePlainText(client.userPoolClientId),
              [LANE_SECRET_KEYS.clientSecret]: SecretValue.resourceAttribute(cfnClient.attrClientSecret),
            },
            removalPolicy: removalPolicy(settings),
          });
          acknowledge(
            secret,
            'AwsSolutions-SMG4',
            'The value is the secret Cognito generated for an app client. Cognito does not rotate client secrets in place; a new secret is a new client, which is a redeploy of this stack.',
          );
          return [lane, { client, secret }];
        }),
      ) as Record<Lane, { client: cognito.UserPoolClient; secret: secretsmanager.Secret }>;

      // Interceptors: one function pair for this tenant environment (D-018). The tenant and environment
      // are set here, by the deployer, and the function refuses a run context issued for any other.
      const interceptorRole = new iam.Role(slice, 'InterceptorRole', {
        roleName: interceptorRoleName(stage, tenantId, environment),
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
        description: `Gateway interceptors of ${tenantId}/${environment}. Reaches tenant data only through a tenant session.`,
      });
      allowLogging(interceptorRole, pool.interceptorLogGroup);
      allowTracing(interceptorRole);
      interceptorRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'AssumeOwnTenantSession',
          // The trust policy of the session role accepts only the tenant and environment of this role's tags.
          actions: ['sts:AssumeRole', 'sts:TagSession'],
          resources: [pool.tenantSessionRole.roleArn],
        }),
      );
      acknowledge(
        interceptorRole,
        'AwsSolutions-IAM5',
        `${LOG_STREAM_WILDCARD_REASON} ${XRAY_WILDCARD_REASON}`,
      );

      const interceptorEnvironment: Omit<
        ComponentEnvironment<z.input<typeof InterceptorEnvSchema>>,
        'AWS_REGION'
      > = {
        [INTERCEPTOR_ENV.BOSUN_STAGE]: stage,
        [INTERCEPTOR_ENV.LOG_LEVEL]: 'info',
        [INTERCEPTOR_ENV.BOSUN_TENANT_ID]: tenantId,
        [INTERCEPTOR_ENV.BOSUN_ENVIRONMENT]: environment,
        [INTERCEPTOR_ENV.LEDGER_TABLE]: ledgerTableName(stage, environment),
        [INTERCEPTOR_ENV.DATA_BUCKET]: pool.dataBucket.bucketName,
        [INTERCEPTOR_ENV.TENANT_SESSION_ROLE_ARN]: pool.tenantSessionRole.roleArn,
        [INTERCEPTOR_ENV.TOKEN_ISSUER]: cellIssuer(stage),
        [INTERCEPTOR_ENV.RUN_CONTEXT_PUBLIC_KEY]: props.runContextPublicKey,
        [INTERCEPTOR_ENV.APPROVAL_PUBLIC_KEY]: props.approvalPublicKey,
      };
      const interceptor = (point: 'request' | 'response') => {
        const fn = bosunFunction(slice, `Interceptor-${point}`, {
          functionName: interceptorFunctionName(stage, tenantId, environment, point),
          description: `Gateway ${point} interceptor of ${tenantId}/${environment}.`,
          entry: `services/interceptor/src/handlers/${point}.ts`,
          role: interceptorRole,
          logGroup: pool.interceptorLogGroup,
          environment: interceptorEnvironment,
          // The gateway waits for the interceptor on every tool call; a slow one is a denied call.
          timeout: Duration.seconds(10),
          memorySize: 1024,
        });
        acknowledge(fn, 'AwsSolutions-L1', NODE24_REASON);
        return fn;
      };
      const requestInterceptor = interceptor('request');
      const responseInterceptor = interceptor('response');

      // Policy engine. A gateway with an engine and no policy denies every call (default deny, §6.6).
      const engine = new agentcore.CfnPolicyEngine(slice, 'PolicyEngine', {
        name: engineName,
        description: `Policies of ${tenantId}/${environment}: platform baseline, pack permits, tenant variants.`,
      });

      // Gateway service role.
      const gatewayRole = new iam.Role(slice, 'GatewayRole', {
        roleName: gatewayRoleName(stage, tenantId, environment),
        description: `Service role of the ${tenantId}/${environment} gateway.`,
        assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
          conditions: {
            StringEquals: { 'aws:SourceAccount': this.account },
            ArnLike: { 'aws:SourceArn': gatewayArnPattern },
          },
        }),
      });
      const workloadIdentityArns = [
        agentcoreArn('workload-identity-directory/default'),
        agentcoreArn(`workload-identity-directory/default/workload-identity/${gatewayNameValue}-*`),
      ];
      const invocable = [requestInterceptor.functionArn, responseInterceptor.functionArn];
      if (mailFunction !== undefined) invocable.push(mailFunction.functionArn);
      gatewayRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'InvokeInterceptorsAndTargets',
          actions: ['lambda:InvokeFunction'],
          resources: invocable,
        }),
      );
      gatewayRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'EvaluatePolicies',
          actions: [
            'bedrock-agentcore:GetPolicyEngine',
            'bedrock-agentcore:AuthorizeAction',
            'bedrock-agentcore:PartiallyAuthorizeActions',
          ],
          resources: [engine.attrPolicyEngineArn, gatewayArnPattern],
        }),
      );
      gatewayRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'OwnWorkloadIdentity',
          actions: ['bedrock-agentcore:GetWorkloadAccessToken'],
          resources: workloadIdentityArns,
        }),
      );

      // Gateway.
      const gateway = new agentcore.CfnGateway(slice, 'Gateway', {
        name: gatewayNameValue,
        description: `Governed tool path of ${tenantId}/${environment}.`,
        protocolType: 'MCP',
        roleArn: gatewayRole.roleArn,
        authorizerType: 'CUSTOM_JWT',
        authorizerConfiguration: {
          customJwtAuthorizer: {
            discoveryUrl,
            // A Cognito access token carries `client_id`, not `aud`: the lane clients of this environment
            // are the audience. A client of the other environment, or of another tenant's pool, is refused.
            allowedClients: LANES.map((lane) => laneClients[lane].client.userPoolClientId),
            allowedScopes: LANES.map((lane) => laneOAuthScope(lane)),
          },
        },
        policyEngineConfiguration: {
          arn: engine.attrPolicyEngineArn,
          mode: settings.policyEngineMode[environment],
        },
        interceptorConfigurations: [
          {
            interceptionPoints: ['REQUEST'],
            interceptor: { lambda: { arn: requestInterceptor.functionArn } },
            // The run context and the approval token travel in request headers (`GATEWAY_HEADERS`).
            inputConfiguration: { passRequestHeaders: true },
          },
          {
            interceptionPoints: ['RESPONSE'],
            interceptor: { lambda: { arn: responseInterceptor.functionArn } },
            inputConfiguration: { passRequestHeaders: true },
          },
        ],
      });
      // The role's policy is a resource of its own; the gateway must not be created before it is attached.
      gateway.node.addDependency(gatewayRole);

      // Targets.
      const targets: agentcore.CfnGatewayTarget[] = [];
      const deployedTargets = new Set<string>();
      const dataset = settings.tmsDatasetByTenant[tenantId];
      if (props.sandbox !== undefined && dataset !== undefined) {
        targets.push(
          this.tmsTarget(slice, gateway, gatewayRole, props.sandbox, dataset, workloadIdentityArns),
        );
        deployedTargets.add('tms');
      }
      if (props.slack) {
        targets.push(this.slackTarget(slice, gateway, gatewayRole, props, workloadIdentityArns));
        deployedTargets.add('slack');
      }
      if (mailFunction !== undefined) {
        const tool = descriptor('mail___sendEmail');
        const target = new agentcore.CfnGatewayTarget(slice, 'MailTarget', {
          gatewayIdentifier: gateway.attrGatewayIdentifier,
          name: tool.target,
          description: 'Outbound e-mail through Amazon SES.',
          credentialProviderConfigurations: [{ credentialProviderType: 'GATEWAY_IAM_ROLE' }],
          targetConfiguration: {
            mcp: {
              lambda: {
                lambdaArn: mailFunction.functionArn,
                toolSchema: {
                  inlinePayload: [
                    {
                      name: tool.tool,
                      description: tool.description,
                      inputSchema: toolSchema(tool.inputSchema),
                    },
                  ],
                },
              },
            },
          },
        });
        target.node.addDependency(gatewayRole);
        targets.push(target);
        deployedTargets.add('mail');
      }
      acknowledge(
        gatewayRole,
        'AwsSolutions-IAM5',
        'AgentCore appends a generated suffix to a gateway name to form its id, and creates the gateway workload identity under the same name; the two wildcards stand for those suffixes after this tenant environment gateway name.',
      );

      // Policies of the pack: the baseline forbids and the permits. One at a time, after the targets:
      // validation checks a policy against the tools the gateway has, and an engine takes one change at
      // a time. A policy about a target this gateway does not have is left out; with no permit, calls to
      // that target stay denied.
      let previous: Construct | undefined;
      for (const policy of props.pack.policies) {
        if (!policyApplies(policy, deployedTargets)) continue;
        const created = this.packPolicy(slice, policy, engine, gateway, settings.policyValidationMode);
        for (const target of targets) created.node.addDependency(target);
        if (previous !== undefined) created.node.addDependency(previous);
        previous = created;
      }

      // Application inference profiles: one per model of the stage, copying its cross-Region system profile
      // and carrying this slice's tenant and environment tags, so that Bedrock's own usage of the tenant
      // environment can be read per profile and cross-checked against the usage records (§5.3). The agent
      // host and the executor call each model through its profile; the map goes to both.
      const modelProfiles: Record<string, string> = {};
      for (const modelId of pinnedModelIds(config.models)) {
        const profile = new bedrock.CfnApplicationInferenceProfile(slice, `ModelProfile-${modelId}`, {
          inferenceProfileName: modelProfileName(stage, tenantId, environment, modelId),
          // Letters, digits, ":" and ".", each followed by at most one space, "_" or "-" (no "/" or ",").
          description: `Model ${modelId} of tenant ${tenantId} in ${environment}. Bedrock usage per tenant.`,
          modelSource: { copyFrom: systemInferenceProfileArn(this, modelId) },
        });
        modelProfiles[modelId] = profile.attrInferenceProfileArn;
      }
      const modelProfilesJson = this.toJsonString(modelProfiles);

      // Agent host.
      const agentHostRole = this.agentHostRole(slice, environment, runtimeName, props, {
        laneSecret: laneClients.agent.secret,
        personaRoles,
        modelProfileArns: Object.values(modelProfiles),
      });
      const hostEnvironment: ComponentEnvironment<z.input<typeof AgentHostEnvSchema>> = {
        [AGENT_HOST_ENV.BOSUN_STAGE]: stage,
        [AGENT_HOST_ENV.AWS_REGION]: this.region,
        [AGENT_HOST_ENV.LOG_LEVEL]: 'info',
        [AGENT_HOST_ENV.BOSUN_TENANT_ID]: tenantId,
        [AGENT_HOST_ENV.BOSUN_ENVIRONMENT]: environment,
        [AGENT_HOST_ENV.PORT]: '8080',
        [AGENT_HOST_ENV.GATEWAY_URL]: gateway.attrGatewayUrl,
        [AGENT_HOST_ENV.LANE_TOKEN_ENDPOINT]: tokenEndpoint,
        [AGENT_HOST_ENV.LANE_CLIENT_SECRET_NAME]: laneClientSecretName(stage, tenantId, environment, 'agent'),
        [AGENT_HOST_ENV.DATA_BUCKET]: pool.dataBucket.bucketName,
        [AGENT_HOST_ENV.TOKEN_ISSUER]: cellIssuer(stage),
        [AGENT_HOST_ENV.RUN_CONTEXT_PUBLIC_KEY]: props.runContextPublicKey,
        // Every model call of the host is screened by the pool's guardrail, by its published version.
        [AGENT_HOST_ENV.GUARDRAIL_ID]: pool.guardrail.id,
        [AGENT_HOST_ENV.GUARDRAIL_VERSION]: pool.guardrail.version,
        [AGENT_HOST_ENV.MODEL_PROFILES]: modelProfilesJson,
        // AGENT_CONTEXT_ARN is absent until the first graph build; the host then reads the
        // `agent-context-arn` parameter that the deployer writes.
      };
      const runtime = new agentcore.CfnRuntime(slice, 'AgentHost', {
        agentRuntimeName: runtimeName,
        description: `Generic agent host of ${tenantId}/${environment}.`,
        agentRuntimeArtifact: {
          containerConfiguration: {
            // By digest, never by tag: what was built is what runs (D-016).
            containerUri: `${cellAccount}.dkr.ecr.${this.region}.amazonaws.com/${ecrRepositoryName(stage, 'agent-host')}@${props.agentHostImageDigest}`,
          },
        },
        roleArn: agentHostRole.roleArn,
        // PUBLIC: see the report of this work package. The host's only action surface is still the
        // gateway; this setting decides what the container could reach, not what it is allowed to do.
        networkConfiguration: { networkMode: 'PUBLIC' },
        protocolConfiguration: 'HTTP',
        environmentVariables: hostEnvironment,
        // An agent step is capped at 300 s (§6.3). A session idle for that long is over.
        lifecycleConfiguration: { idleRuntimeSessionTimeout: 300, maxLifetime: 3600 },
      });
      runtime.node.addDependency(agentHostRole);
      const endpoint = new agentcore.CfnRuntimeEndpoint(slice, 'AgentHostEndpoint', {
        agentRuntimeId: runtime.attrAgentRuntimeId,
        agentRuntimeVersion: runtime.attrAgentRuntimeVersion,
        name: AGENT_RUNTIME_ENDPOINT,
        description: 'The endpoint step executors invoke. It pins the runtime version of this deployment.',
      });

      // Parameters that the shared executor reads by name through a tenant session.
      const parameters: Partial<Record<TenantParameter, string>> = {
        'gateway-url': gateway.attrGatewayUrl,
        'gateway-arn': gateway.attrGatewayArn,
        'policy-engine-arn': engine.attrPolicyEngineArn,
        'lane-token-endpoint': tokenEndpoint,
        'agent-runtime-arn': runtime.attrAgentRuntimeArn,
        'model-profiles': modelProfilesJson,
        // 'agent-context-arn' is written by the control plane's deployer when it builds the graph (D-011).
      };
      for (const [name, value] of Object.entries(parameters) as [TenantParameter, string][]) {
        new ssm.StringParameter(slice, `Parameter-${name}`, {
          parameterName: tenantParameterName(stage, tenantId, environment, name),
          description: `${name} of ${tenantId}/${environment}.`,
          stringValue: value,
        });
      }

      new CfnOutput(this, `GatewayUrl-${environment}`, { value: gateway.attrGatewayUrl });
      new CfnOutput(this, `GatewayArn-${environment}`, { value: gateway.attrGatewayArn });
      new CfnOutput(this, `PolicyEngineId-${environment}`, { value: engine.attrPolicyEngineId });
      new CfnOutput(this, `AgentRuntimeArn-${environment}`, { value: runtime.attrAgentRuntimeArn });
      new CfnOutput(this, `AgentRuntimeEndpointArn-${environment}`, {
        value: endpoint.attrAgentRuntimeEndpointArn,
      });
      new CfnOutput(this, `Targets-${environment}`, { value: [...deployedTargets].join(',') || 'none' });
    }

    new CfnOutput(this, 'LaneUserPoolId', { value: lanePool.userPoolId });
    new CfnOutput(this, 'LaneTokenEndpoint', { value: tokenEndpoint });
  }

  private packPolicy(
    scope: Construct,
    policy: PackPolicy,
    engine: agentcore.CfnPolicyEngine,
    gateway: agentcore.CfnGateway,
    validationMode: string,
  ): agentcore.CfnPolicy {
    const statement = policy.statement.replaceAll('{{gatewayArn}}', gateway.attrGatewayArn);
    return new agentcore.CfnPolicy(scope, `Policy-${policy.id}`, {
      name: policy.id,
      description: policy.title.slice(0, 200),
      policyEngineId: engine.attrPolicyEngineId,
      // `cedar` takes a Cedar statement; `policy` takes a statement in the Dogwood dialect.
      definition: policy.language === 'cedar' ? { cedar: { statement } } : { policy: { statement } },
      validationMode,
    });
  }

  /** The sandbox TMS as an OpenAPI target, called with a client-credentials token of the sandbox's own identity provider. */
  private tmsTarget(
    scope: Construct,
    gateway: agentcore.CfnGateway,
    gatewayRole: iam.Role,
    sandbox: SandboxConnection,
    dataset: string,
    workloadIdentityArns: string[],
  ): agentcore.CfnGatewayTarget {
    const secretArn = sandbox.clientSecretArns[dataset];
    const clientId = sandbox.clientIds[dataset];
    if (secretArn === undefined || clientId === undefined) {
      throw new Error(`The sandbox connection has no client for dataset "${dataset}".`);
    }
    const provider = new agentcore.CfnOAuth2CredentialProvider(scope, 'TmsCredentials', {
      name: `${gateway.name}-tms`,
      credentialProviderVendor: 'CustomOauth2',
      oauth2ProviderConfigInput: {
        customOauth2ProviderConfig: {
          oauthDiscovery: { discoveryUrl: sandbox.discoveryUrl },
          clientId,
          // The secret stays where the sandbox stack put it; no component of the platform holds it.
          clientSecretSource: 'EXTERNAL',
          clientSecretConfig: { secretId: secretArn, jsonKey: CLIENT_SECRET_KEYS.clientSecret },
        },
      },
    });
    const vault = localArn(this, 'bedrock-agentcore', 'token-vault/default');
    gatewayRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'GetTmsToken',
        actions: ['bedrock-agentcore:GetResourceOauth2Token'],
        resources: [vault, provider.attrCredentialProviderArn, ...workloadIdentityArns],
      }),
    );
    gatewayRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadTmsClientSecret',
        actions: ['secretsmanager:GetSecretValue'],
        resources: [secretArn],
      }),
    );
    const target = new agentcore.CfnGatewayTarget(scope, 'TmsTarget', {
      gatewayIdentifier: gateway.attrGatewayIdentifier,
      name: 'tms',
      description: `Transport-management system, dataset ${dataset}.`,
      credentialProviderConfigurations: [
        {
          credentialProviderType: 'OAUTH',
          credentialProvider: {
            oauthCredentialProvider: {
              providerArn: provider.attrCredentialProviderArn,
              grantType: 'CLIENT_CREDENTIALS',
              // The dataset scope decides which data the sandbox serves; the client has exactly this one.
              scopes: [
                `${SANDBOX_RESOURCE_SERVER_ID}/access`,
                `${SANDBOX_RESOURCE_SERVER_ID}/dataset.${dataset}`,
              ],
            },
          },
        },
      ],
      targetConfiguration: {
        mcp: {
          openApiSchema: { inlinePayload: Stack.of(this).toJsonString(tmsOpenApiDocument(sandbox.apiUrl)) },
        },
      },
    });
    target.node.addDependency(gatewayRole);
    return target;
  }

  /** Slack's `chat.postMessage` with the bot token the owner stored after installing the Slack app. */
  private slackTarget(
    scope: Construct,
    gateway: agentcore.CfnGateway,
    gatewayRole: iam.Role,
    props: TenantStackProps,
    workloadIdentityArns: string[],
  ): agentcore.CfnGatewayTarget {
    const secretName = slackTokenSecretName(props.config.stage, props.tenantId);
    const secretArnPrefix = localArn(this, 'secretsmanager', `secret:${secretName}`);
    const provider = new agentcore.CfnApiKeyCredentialProvider(scope, 'SlackCredentials', {
      name: `${gateway.name}-slack`,
      apiKeySecretSource: 'EXTERNAL',
      apiKeySecretConfig: { secretId: secretArnPrefix, jsonKey: SLACK_SECRET_KEY },
    });
    const vault = localArn(this, 'bedrock-agentcore', 'token-vault/default');
    gatewayRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'GetSlackToken',
        actions: ['bedrock-agentcore:GetResourceApiKey'],
        resources: [vault, provider.attrCredentialProviderArn, ...workloadIdentityArns],
      }),
    );
    gatewayRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadSlackToken',
        actions: ['secretsmanager:GetSecretValue'],
        // Secrets Manager appends six characters to a secret's name in its ARN.
        resources: [`${secretArnPrefix}-??????`],
      }),
    );
    const target = new agentcore.CfnGatewayTarget(scope, 'SlackTarget', {
      gatewayIdentifier: gateway.attrGatewayIdentifier,
      name: 'slack',
      description: 'Slack workspace of the tenant: post a message.',
      credentialProviderConfigurations: [
        {
          credentialProviderType: 'API_KEY',
          credentialProvider: {
            apiKeyCredentialProvider: {
              providerArn: provider.attrCredentialProviderArn,
              credentialLocation: 'HEADER',
              credentialParameterName: 'Authorization',
              credentialPrefix: 'Bearer ',
            },
          },
        },
      ],
      targetConfiguration: {
        mcp: { openApiSchema: { inlinePayload: JSON.stringify(slackOpenApiDocument()) } },
      },
    });
    target.node.addDependency(gatewayRole);
    return target;
  }

  private mailTarget(mailFrom: string, props: TenantStackProps) {
    const { config, settings, tenantId } = props;
    const stage = config.stage;
    const name = `${resourcePrefix(stage)}-${tenantId}-mail-target`;
    const group = logGroup(this, 'MailTargetLogs', `/bosun/${stage}/mail-target/${tenantId}`, settings);
    const role = new iam.Role(this, 'MailTargetRole', {
      roleName: name,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: `Mail target of tenant ${tenantId}: sends from one address through Amazon SES.`,
    });
    allowLogging(role, group);
    allowTracing(role);
    const domain = mailFrom.split('@').at(-1) ?? mailFrom;
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'SendFromConfiguredAddress',
        actions: ['ses:SendEmail'],
        // The verified identity is the address or its domain, whichever the owner verified.
        resources: [mailFrom, domain].map((identity) => localArn(this, 'ses', `identity/${identity}`)),
        conditions: { StringEquals: { 'ses:FromAddress': mailFrom } },
      }),
    );
    acknowledge(role, 'AwsSolutions-IAM5', `${LOG_STREAM_WILDCARD_REASON} ${XRAY_WILDCARD_REASON}`);
    const fn = bosunFunction(this, 'MailTarget', {
      functionName: name,
      description: `Gateway mail target of tenant ${tenantId}.`,
      entry: 'infra/lib/lambda/mail-target.ts',
      role,
      logGroup: group,
      environment: { MAIL_FROM: mailFrom },
      timeout: Duration.seconds(15),
      memorySize: 256,
    });
    acknowledge(fn, 'AwsSolutions-L1', NODE24_REASON);
    return fn;
  }

  /** Execution role of one tenant environment's agent host (§9.2). */
  private agentHostRole(
    scope: Construct,
    environment: Environment,
    runtimeName: string,
    props: TenantStackProps,
    own: {
      readonly laneSecret: secretsmanager.ISecret;
      readonly personaRoles: readonly iam.IRole[];
      /** This tenant environment's application inference profiles, and no other. */
      readonly modelProfileArns: readonly string[];
    },
  ): iam.Role {
    const { config, tenantId, pool } = props;
    const stage = config.stage;
    const agentcoreArn = (resource: string) => localArn(this, 'bedrock-agentcore', resource);
    const runtimeLogs = localArn(this, 'logs', `log-group:/aws/bedrock-agentcore/runtimes/${runtimeName}-*`);

    const role = new iam.Role(scope, 'AgentHostRole', {
      roleName: agentHostRoleName(stage, tenantId, environment),
      description: `Agent host of ${tenantId}/${environment}: models, its own lane client, its tenant's bundles.`,
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': agentcoreArn(`runtime/${runtimeName}-*`) },
        },
      }),
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'PullOwnImage',
        actions: ['ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer'],
        resources: [
          `arn:aws:ecr:${this.region}:${config.accounts.cell}:repository/${ecrRepositoryName(stage, 'agent-host')}`,
        ],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'EcrLogin',
        // ecr:GetAuthorizationToken does not support resource-level permissions.
        actions: ['ecr:GetAuthorizationToken'],
        resources: ['*'],
      }),
    );
    // AgentCore Runtime writes the container's output to a log group it names after the runtime id.
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'RuntimeLogGroup',
        actions: ['logs:CreateLogGroup', 'logs:DescribeLogStreams'],
        resources: [runtimeLogs],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'RuntimeLogStreams',
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [`${runtimeLogs}:log-stream:*`],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DescribeLogGroups',
        // logs:DescribeLogGroups is evaluated against every log group of the account and Region.
        actions: ['logs:DescribeLogGroups'],
        resources: [localArn(this, 'logs', 'log-group:*')],
      }),
    );
    allowLogging(role, pool.agentHostLogGroup);
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WriteTraces',
        // The X-Ray actions do not support resource-level permissions.
        actions: [
          'xray:PutTraceSegments',
          'xray:PutTelemetryRecords',
          'xray:GetSamplingRules',
          'xray:GetSamplingTargets',
        ],
        resources: ['*'],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'RuntimeMetrics',
        // cloudwatch:PutMetricData does not support resource-level permissions; the namespace is fixed.
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
        conditions: { StringEquals: { 'cloudwatch:namespace': 'bedrock-agentcore' } },
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'OwnWorkloadIdentity',
        actions: [
          'bedrock-agentcore:GetWorkloadAccessToken',
          'bedrock-agentcore:GetWorkloadAccessTokenForJWT',
          'bedrock-agentcore:GetWorkloadAccessTokenForUserId',
        ],
        resources: [
          agentcoreArn('workload-identity-directory/default'),
          agentcoreArn(`workload-identity-directory/default/workload-identity/${runtimeName}-*`),
        ],
      }),
    );
    for (const statement of bedrockModelStatements(this, config.models, own.modelProfileArns)) {
      role.addToPolicy(statement);
    }
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ApplyPoolGuardrail',
        // A model call that names a guardrail needs this permission on that guardrail, and on no other.
        actions: ['bedrock:ApplyGuardrail'],
        resources: [pool.guardrail.arn],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadOwnAgentLaneClient',
        // The agent lane only. The step and approved lanes belong to the executor.
        actions: ['secretsmanager:GetSecretValue'],
        resources: [own.laneSecret.secretArn],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadOwnBundles',
        actions: ['s3:GetObject'],
        resources: [pool.dataBucket.arnForObjects(`${tenantId}/bundles/*`)],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DecryptThroughS3',
        actions: ['kms:Decrypt'],
        resources: [pool.dataKey.keyArn],
        conditions: { StringEquals: { 'kms:ViaService': `s3.${this.region}.amazonaws.com` } },
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadOwnAgentContextParameter',
        actions: ['ssm:GetParameter'],
        resources: [
          localArn(
            this,
            'ssm',
            `parameter${tenantParameterName(stage, tenantId, environment, 'agent-context-arn')}`,
          ),
        ],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ActAsOwnPersonas',
        actions: ['sts:AssumeRole'],
        resources: own.personaRoles.map((persona) => persona.roleArn),
      }),
    );
    acknowledge(
      role,
      'AwsSolutions-IAM5',
      `${LOG_STREAM_WILDCARD_REASON} ${MODEL_WILDCARD_REASON} The remaining wildcards: ecr:GetAuthorizationToken, the X-Ray actions and cloudwatch:PutMetricData (limited to the bedrock-agentcore namespace) do not support resource-level permissions; logs:DescribeLogGroups is evaluated against all log groups; the generated suffix of this runtime id in its log group and workload identity; and the objects under this tenant bundle prefix.`,
    );
    return role;
  }
}
