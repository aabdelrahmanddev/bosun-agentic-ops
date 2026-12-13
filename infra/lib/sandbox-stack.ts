import { logGroupName, resourcePrefix, SANDBOX_TMS_ENV, type SandboxTmsEnvSchema } from '@bosun/contracts';
import { CfnOutput, Duration, SecretValue, Stack, type StackProps } from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';
import type { z } from 'zod';
import type { SandboxConnection } from './config.ts';
import {
  cognitoDomainPrefix,
  SANDBOX_DATABASE_NAME,
  SANDBOX_RESOURCE_SERVER_ID,
  sandboxClientSecretName,
} from './names.ts';
import {
  acknowledge,
  addRejectFlowLogs,
  allowLogging,
  allowTracing,
  bosunFunction,
  type ComponentEnvironment,
  firstTwoAvailabilityZones,
  LOG_STREAM_WILDCARD_REASON,
  logGroup,
  NODE24_REASON,
  removalPolicy,
  type StageProps,
  XRAY_WILDCARD_REASON,
} from './shared.ts';

/** The JSON keys of a sandbox client secret. The gateway's credential provider reads `clientSecret`. */
export const CLIENT_SECRET_KEYS = { clientId: 'clientId', clientSecret: 'clientSecret' } as const;

/**
 * The sandbox system of record (§13.2, D-014): the transport-management system the demo tenants connect,
 * as a real REST service with its own identity provider. One Lambda function behind an HTTP API, storing
 * its data in Aurora PostgreSQL Serverless v2 through the RDS Data API. It stands in for a tenant's
 * system, so nothing of the platform is in this stack and nothing of this stack trusts the platform:
 * a caller is whoever holds a client of the sandbox identity provider.
 */
export class SandboxStack extends Stack {
  /** What a tenant slice in the same account needs to connect. Tokens; valid inside this app only. */
  readonly connection: SandboxConnection;

  /** Resolved at deployment, so that synthesis never asks an account which zones it has. */
  override get availabilityZones(): string[] {
    return firstTwoAvailabilityZones();
  }

  constructor(
    scope: Construct,
    id: string,
    props: StackProps & StageProps & { readonly poolAccount: string },
  ) {
    super(scope, id, props);
    const { config, settings } = props;
    const stage = config.stage;
    const prefix = resourcePrefix(stage);
    const crossAccount = props.poolAccount !== this.account;

    // --- Database -----------------------------------------------------------------------------------
    //
    // Aurora needs a subnet group in two Availability Zones even when it is reached through the Data API
    // only. The VPC has no gateway, no endpoint and no route anywhere: it costs nothing and admits nothing.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      vpcName: `${prefix}-sandbox`,
      ipAddresses: ec2.IpAddresses.cidr('10.41.0.0/24'),
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 26 }],
      restrictDefaultSecurityGroup: false,
    });
    addRejectFlowLogs(vpc, `/bosun/${stage}/sandbox-vpc-flow`, settings);
    const databaseSecurityGroup = new ec2.SecurityGroup(this, 'DatabaseSecurityGroup', {
      vpc,
      description: 'Sandbox TMS database. No inbound rule: it is reached through the RDS Data API only.',
      allowAllOutbound: false,
    });

    const pauses = settings.sandboxDb.minAcu === 0;
    const database = new rds.DatabaseCluster(this, 'Database', {
      clusterIdentifier: `${prefix}-sandbox-tms`,
      engine: rds.DatabaseClusterEngine.auroraPostgres({ version: rds.AuroraPostgresEngineVersion.VER_17_5 }),
      writer: rds.ClusterInstance.serverlessV2('writer', { publiclyAccessible: false }),
      // Scales to zero when idle; the first request after a pause waits for the resume, which is why the
      // function's time-out is 29 s.
      serverlessV2MinCapacity: settings.sandboxDb.minAcu,
      serverlessV2MaxCapacity: settings.sandboxDb.maxAcu,
      ...(pauses
        ? { serverlessV2AutoPauseDuration: Duration.minutes(settings.sandboxDb.autoPauseMinutes) }
        : {}),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [databaseSecurityGroup],
      defaultDatabaseName: SANDBOX_DATABASE_NAME,
      credentials: rds.Credentials.fromGeneratedSecret('tms_admin', {
        secretName: `bosun/${stage}/sandbox/tms-db`,
      }),
      enableDataApi: true,
      iamAuthentication: true,
      storageEncrypted: true,
      backup: { retention: Duration.days(1) },
      // Sandbox data is synthetic and re-seeded by `make seed`; the cluster goes with the stack.
      deletionProtection: settings.retainData,
      removalPolicy: removalPolicy(settings),
    });
    const databaseSecret = database.secret;
    if (databaseSecret === undefined) throw new Error('The sandbox cluster has no generated secret.');
    if (!settings.retainData) {
      acknowledge(
        database,
        'AwsSolutions-RDS10',
        'The sandbox holds synthetic data that the seed command restores. Deletion protection would make the teardown of a stage fail and keep the cluster costing money.',
      );
    }
    acknowledge(
      database.node.findChild('Secret'),
      'AwsSolutions-SMG4',
      'Rotation needs a function that reaches both the database port and Secrets Manager; this VPC has neither a route nor an endpoint. The cluster holds synthetic data and lives for a work session.',
    );

    // --- Identity provider of the sandbox -----------------------------------------------------------

    const datasets = [...new Set(Object.values(settings.tmsDatasetByTenant))].sort();
    if (!datasets.includes(settings.tmsAdminDataset)) {
      throw new Error(
        `The admin client's dataset "${settings.tmsAdminDataset}" is not a dataset of any tenant.`,
      );
    }

    const identityProvider = new cognito.UserPool(this, 'IdentityProvider', {
      userPoolName: `${prefix}-sandbox-idp`,
      selfSignUpEnabled: false,
      // The pool has no users: every client is a machine client. The settings below make sure that a
      // user created by mistake could not sign in with a weak password or without a second factor.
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
      identityProvider,
      'AwsSolutions-COG8',
      'Threat protection (the Plus feature plan) watches user sign-ins. This pool issues client-credentials tokens to machine clients only and has no users.',
    );
    const domain = identityProvider.addDomain('Domain', {
      cognitoDomain: { domainPrefix: cognitoDomainPrefix(stage, 'sandbox', this.account) },
    });
    const authHost = `${domain.domainName}.auth.${this.region}.amazoncognito.com`;
    const issuer = `https://cognito-idp.${this.region}.amazonaws.com/${identityProvider.userPoolId}`;

    const scope_ = (name: string, description: string) =>
      new cognito.ResourceServerScope({ scopeName: name, scopeDescription: description });
    const accessScope = scope_('access', 'Read and write shipments, charges and exceptions.');
    const adminScope = scope_('admin', 'Use the administrative switches of the sandbox.');
    const datasetScopes = new Map(
      datasets.map((dataset) => [dataset, scope_(`dataset.${dataset}`, `Selects the ${dataset} dataset.`)]),
    );
    const resourceServer = identityProvider.addResourceServer('TmsResourceServer', {
      identifier: SANDBOX_RESOURCE_SERVER_ID,
      userPoolResourceServerName: 'Transport Management System API',
      scopes: [accessScope, adminScope, ...datasetScopes.values()],
    });

    // When the pool account is another account, CloudFormation there reads the dataset clients' secrets
    // to configure the gateway's credential provider. That needs a key that account may use, because the
    // key AWS manages for Secrets Manager cannot be shared.
    const sharedSecretKey = crossAccount
      ? new kms.Key(this, 'ClientSecretKey', {
          alias: `alias/${prefix}-sandbox-clients`,
          description: 'Encrypts the sandbox TMS client secrets that the pool account reads.',
          enableKeyRotation: true,
          removalPolicy: removalPolicy(settings),
        })
      : undefined;

    // One client per dataset. A token must carry exactly one dataset scope, and the service takes the
    // dataset from the token and from nowhere else, so each client can only ever see its own dataset.
    const machineClient = (name: string, scopes: cognito.ResourceServerScope[], share: boolean) => {
      const client = identityProvider.addClient(`Client-${name}`, {
        userPoolClientName: `${prefix}-sandbox-tms-${name}`,
        generateSecret: true,
        authFlows: {},
        oAuth: {
          flows: { clientCredentials: true },
          scopes: scopes.map((scope) => cognito.OAuthScope.resourceServer(resourceServer, scope)),
        },
        accessTokenValidity: Duration.minutes(60),
        enableTokenRevocation: true,
      });
      const cfnClient = client.node.defaultChild;
      if (!(cfnClient instanceof cognito.CfnUserPoolClient)) throw new Error('Expected a CfnUserPoolClient.');
      const secret = new secretsmanager.Secret(this, `ClientSecret-${name}`, {
        secretName: sandboxClientSecretName(stage, name),
        description: `Client id and secret of the sandbox TMS client "${name}".`,
        ...(share && sharedSecretKey !== undefined ? { encryptionKey: sharedSecretKey } : {}),
        secretObjectValue: {
          [CLIENT_SECRET_KEYS.clientId]: SecretValue.unsafePlainText(client.userPoolClientId),
          // The secret Cognito generated, taken from the resource attribute; it never appears in the template.
          [CLIENT_SECRET_KEYS.clientSecret]: SecretValue.resourceAttribute(cfnClient.attrClientSecret),
        },
        removalPolicy: removalPolicy(settings),
      });
      acknowledge(
        secret,
        'AwsSolutions-SMG4',
        'The value is the secret Cognito generated for an app client. Cognito does not rotate client secrets in place; a new secret is a new client, which is a redeploy of this stack.',
      );
      if (share && crossAccount) {
        secret.addToResourcePolicy(
          new iam.PolicyStatement({
            sid: 'PoolAccountReads',
            principals: [new iam.AccountPrincipal(props.poolAccount)],
            actions: ['secretsmanager:GetSecretValue'],
            resources: ['*'],
          }),
        );
        sharedSecretKey?.grantDecrypt(new iam.AccountPrincipal(props.poolAccount));
      }
      return { client, secret };
    };

    const required = (dataset: string): cognito.ResourceServerScope => {
      const found = datasetScopes.get(dataset);
      if (found === undefined) throw new Error(`No scope for dataset "${dataset}".`);
      return found;
    };
    const datasetClients = datasets.map((dataset) => ({
      dataset,
      ...machineClient(dataset, [accessScope, required(dataset)], true),
    }));
    // The admin client drives the sandbox's one fault switch ("commit, then drop the response", demo stage 7).
    const adminClient = machineClient(
      'admin',
      [accessScope, adminScope, required(settings.tmsAdminDataset)],
      false,
    );

    // --- Service ------------------------------------------------------------------------------------

    const serviceLogs = logGroup(this, 'ServiceLogs', logGroupName(stage, 'sandbox-tms'), settings);
    const role = new iam.Role(this, 'ServiceRole', {
      roleName: `${prefix}-sandbox-tms`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'The sandbox TMS function: its database through the Data API, and nothing else.',
    });
    allowLogging(role, serviceLogs);
    allowTracing(role);
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'UseDataApi',
        actions: [
          'rds-data:ExecuteStatement',
          'rds-data:BeginTransaction',
          'rds-data:CommitTransaction',
          'rds-data:RollbackTransaction',
        ],
        resources: [database.clusterArn],
      }),
    );
    databaseSecret.grantRead(role);
    acknowledge(role, 'AwsSolutions-IAM5', `${LOG_STREAM_WILDCARD_REASON} ${XRAY_WILDCARD_REASON}`);

    const environment: ComponentEnvironment<z.input<typeof SandboxTmsEnvSchema>> = {
      [SANDBOX_TMS_ENV.TMS_DB_CLUSTER_ARN]: database.clusterArn,
      [SANDBOX_TMS_ENV.TMS_DB_SECRET_ARN]: databaseSecret.secretArn,
      [SANDBOX_TMS_ENV.TMS_DB_NAME]: SANDBOX_DATABASE_NAME,
      [SANDBOX_TMS_ENV.LOG_LEVEL]: 'info',
    };
    const service = bosunFunction(this, 'Service', {
      functionName: `${prefix}-sandbox-tms`,
      description: 'Sandbox transport-management system (REST, HTTP API payload format 2.0).',
      entry: 'services/sandbox-tms/src/handler.ts',
      role,
      logGroup: serviceLogs,
      environment,
      // Below API Gateway's 30 s integration limit, and long enough for a paused cluster to resume.
      timeout: Duration.seconds(29),
      memorySize: 512,
    });
    acknowledge(service, 'AwsSolutions-L1', NODE24_REASON);

    const authorizer = new HttpJwtAuthorizer('TmsAuthorizer', issuer, {
      authorizerName: `${prefix}-sandbox-tms`,
      // A Cognito access token has no `aud`; API Gateway then checks `client_id` against this list.
      jwtAudience: [
        ...datasetClients.map(({ client }) => client.userPoolClientId),
        adminClient.client.userPoolClientId,
      ],
    });
    const accessLogs = logGroup(this, 'ApiAccessLogs', `/bosun/${stage}/sandbox-tms-api`, settings);
    const api = new apigwv2.HttpApi(this, 'Api', {
      apiName: `${prefix}-sandbox-tms`,
      description: 'Sandbox transport-management system.',
      createDefaultStage: false,
      // Every route, present and future, needs a token: the authorizer is the API's default.
      defaultAuthorizer: authorizer,
      defaultIntegration: new HttpLambdaIntegration('ServiceIntegration', service, {
        payloadFormatVersion: apigwv2.PayloadFormatVersion.VERSION_2_0,
      }),
    });
    const stageResource = new apigwv2.HttpStage(this, 'ApiStage', {
      httpApi: api,
      stageName: '$default',
      autoDeploy: true,
      throttle: { rateLimit: 20, burstLimit: 40 },
      accessLogSettings: { destination: new apigwv2.LogGroupLogDestination(accessLogs) },
    });
    const apiUrl = `https://${api.apiId}.execute-api.${this.region}.amazonaws.com`;

    this.connection = {
      apiUrl,
      discoveryUrl: `${issuer}/.well-known/openid-configuration`,
      clientIds: Object.fromEntries(
        datasetClients.map(({ dataset, client }) => [dataset, client.userPoolClientId]),
      ),
      clientSecretArns: Object.fromEntries(
        datasetClients.map(({ dataset, secret }) => [dataset, secret.secretArn]),
      ),
    };

    new CfnOutput(this, 'ApiUrl', { value: apiUrl });
    new CfnOutput(this, 'ApiStageName', { value: stageResource.stageName });
    new CfnOutput(this, 'DiscoveryUrl', { value: this.connection.discoveryUrl });
    new CfnOutput(this, 'TokenEndpoint', { value: `https://${authHost}/oauth2/token` });
    new CfnOutput(this, 'DatabaseClusterArn', { value: database.clusterArn });
    new CfnOutput(this, 'DatabaseSecretArn', { value: databaseSecret.secretArn });
    new CfnOutput(this, 'DatabaseName', { value: SANDBOX_DATABASE_NAME });
    new CfnOutput(this, 'AdminClientSecretArn', { value: adminClient.secret.secretArn });
    for (const { dataset, client, secret } of datasetClients) {
      new CfnOutput(this, `ClientId-${dataset}`, { value: client.userPoolClientId });
      new CfnOutput(this, `ClientSecretArn-${dataset}`, { value: secret.secretArn });
    }
  }
}
