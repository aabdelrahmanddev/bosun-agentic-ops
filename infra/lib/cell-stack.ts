import {
  approvalRequestQueueName,
  CONTROL_PLANE_ENV,
  type ControlPlaneEnvSchema,
  CROSS_ACCOUNT_ROLES,
  crossAccountRoleName,
  ENVIRONMENTS,
  kmsAliases,
  logGroupName,
  RUN_EVENT_DETAIL_TYPE,
  RUN_EVENT_SOURCE,
  resourcePrefix,
  roleArn,
  runEventBusName,
  runEventQueueName,
  type StageName,
  type TenantId,
  webhookSecretName,
} from '@bosun/contracts';
import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventTargets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as rds from 'aws-cdk-lib/aws-rds';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';
import type { z } from 'zod';
import { bedrockModelStatements, MODEL_WILDCARD_REASON } from './models.ts';
import {
  CONTROL_PLANE_HEALTH_PATH,
  CONTROL_PLANE_PORT,
  CONTROL_PLANE_READY_PATH,
  cellDataKeyAlias,
  cognitoDomainPrefix,
  controlPlaneTaskRoleName,
  ecrRepositoryName,
  executorRoleName,
  REGISTRY_DATABASE_NAME,
  WEB_SIGN_IN_CALLBACK_PATH,
  WEB_SIGN_OUT_PATH,
} from './names.ts';
import {
  acknowledge,
  addRejectFlowLogs,
  type ComponentEnvironment,
  firstTwoAvailabilityZones,
  logGroup,
  privateBucket,
  removalPolicy,
  type StageProps,
} from './shared.ts';

export interface CellStackProps extends StackProps, StageProps {
  /** `sha256:…` digest of the control-plane image in this stage's repository. */
  readonly controlPlaneImageDigest: string;
  /** Origin of the web app (`https://…`), once the Web stack exists. Sign-in redirects are allowed to it. */
  readonly webOrigin: string | undefined;
}

/**
 * The control plane of one cell (§5.2, §6.1): the API on Fargate behind a load balancer, the registry, the
 * users' identity provider, the signing keys, the bus and queues that carry run events and approval
 * requests from the pool account, and the alarms for the service levels that these resources can measure.
 */
const VPC_CIDR = '10.40.0.0/20';

/** Stages whose users the demo runner signs in through the API (see the web client below). */
const DEMO_RUNNER_STAGES: ReadonlySet<StageName> = new Set<StageName>(['dev', 'demo']);

export class CellStack extends Stack {
  readonly loadBalancer: elbv2.ApplicationLoadBalancer;
  readonly userPool: cognito.UserPool;
  readonly userPoolDomainName: string;
  readonly logBucket: s3.Bucket;

  /** Resolved at deployment, so that synthesis never asks an account which zones it has. */
  override get availabilityZones(): string[] {
    return firstTwoAvailabilityZones();
  }

  constructor(scope: Construct, id: string, props: CellStackProps) {
    super(scope, id, props);
    const { config, settings } = props;
    const stage = config.stage;
    const prefix = resourcePrefix(stage);
    const poolAccount = config.accounts.pool;
    const aliases = kmsAliases(stage);

    // --- Keys ---------------------------------------------------------------------------------------

    const dataKey = new kms.Key(this, 'DataKey', {
      alias: cellDataKeyAlias(stage),
      description: 'Encrypts the data of the cell: the registry and the alarm topic.',
      enableKeyRotation: true,
      removalPolicy: removalPolicy(settings),
      pendingWindow: Duration.days(7),
    });

    // Asymmetric keys cannot rotate automatically; a new key is a new alias target and a redeploy of the
    // components that hold the public key.
    const signingKey = (id: string, alias: string, description: string) =>
      new kms.Key(this, id, {
        alias,
        description,
        keySpec: kms.KeySpec.ECC_NIST_P256,
        keyUsage: kms.KeyUsage.SIGN_VERIFY,
        removalPolicy: removalPolicy(settings),
        pendingWindow: Duration.days(7),
      });
    const runContextKey = signingKey(
      'RunContextKey',
      aliases.runContext,
      'Signs run contexts. Only the step executors of the pool account may sign.',
    );
    const approvalKey = signingKey(
      'ApprovalKey',
      aliases.approval,
      'Signs approval tokens. Only the approval service of the control plane may sign.',
    );
    const manifestKey = signingKey(
      'ManifestKey',
      aliases.manifest,
      'Signs bundle manifests at promotion. Only the release service of the control plane may sign.',
    );

    // The executors sign run contexts themselves, so that running executions survive an outage of the
    // control plane (D-018). They live in the pool account; the key policy names their roles and nothing
    // else of that account. The condition is on the role ARN, which holds before the role exists.
    const executorRoleArns = ENVIRONMENTS.map((environment) =>
      roleArn(poolAccount, executorRoleName(stage, environment)),
    );
    const fromExecutors = { ArnEquals: { 'aws:PrincipalArn': executorRoleArns } };
    runContextKey.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'ExecutorsSignRunContexts',
        principals: [new iam.AccountPrincipal(poolAccount)],
        actions: ['kms:Sign'],
        resources: ['*'],
        conditions: fromExecutors,
      }),
    );

    // --- Network ------------------------------------------------------------------------------------
    //
    // Budget profile (§13.2): no NAT gateway. A NAT gateway costs about $0.045 an hour before traffic,
    // 15 % of the $0.30 an hour the demo cell may cost, and the interface endpoints that would replace it
    // (ECR, logs, Secrets Manager, KMS, SQS, STS, Bedrock and more) cost more than that together.
    // So the tasks run in public subnets with a public address for their outbound calls, and accept
    // connections only from the load balancer. The load balancer and the database are in subnets with no
    // route to the internet at all; the only way in is CloudFront through a VPC origin.
    // Two Availability Zones exist because the load balancer and the database subnet group require two;
    // one task and one database instance run, in one zone, as the profile says.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      vpcName: `${prefix}-cell`,
      ipAddresses: ec2.IpAddresses.cidr(VPC_CIDR),
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24, mapPublicIpOnLaunch: false },
        { name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
      // Restricting the default security group would add a custom-resource function to the stack. Nothing
      // here uses the default group: every resource names its own.
      restrictDefaultSecurityGroup: false,
    });
    addRejectFlowLogs(vpc, `/bosun/${stage}/cell-vpc-flow`, settings);

    // --- Logs bucket --------------------------------------------------------------------------------

    this.logBucket = privateBucket(
      this,
      'LogBucket',
      {
        bucketName: `${prefix}-cell-logs-${this.account}-${this.region}`,
        lifecycleRules: [{ id: 'ExpireLogs', expiration: Duration.days(settings.logRetentionDays) }],
      },
      settings,
    );
    acknowledge(
      this.logBucket,
      'AwsSolutions-S1',
      'This bucket is the destination of the access logs of the load balancer. Logging its own access into itself would only produce a loop.',
    );

    // --- Registry -----------------------------------------------------------------------------------

    const serviceSecurityGroup = new ec2.SecurityGroup(this, 'ServiceSecurityGroup', {
      vpc,
      description: 'Control-plane tasks. Inbound from the load balancer only.',
      allowAllOutbound: true,
    });
    const registrySecurityGroup = new ec2.SecurityGroup(this, 'RegistrySecurityGroup', {
      vpc,
      description: 'Registry database. Inbound from the control-plane tasks only.',
      allowAllOutbound: false,
    });

    const pauses = settings.registry.minAcu === 0;
    const registry = new rds.DatabaseCluster(this, 'Registry', {
      clusterIdentifier: `${prefix}-registry`,
      engine: rds.DatabaseClusterEngine.auroraPostgres({ version: rds.AuroraPostgresEngineVersion.VER_17_5 }),
      writer: rds.ClusterInstance.serverlessV2('writer', { publiclyAccessible: false }),
      serverlessV2MinCapacity: settings.registry.minAcu,
      serverlessV2MaxCapacity: settings.registry.maxAcu,
      ...(pauses
        ? { serverlessV2AutoPauseDuration: Duration.minutes(settings.registry.autoPauseMinutes) }
        : {}),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [registrySecurityGroup],
      defaultDatabaseName: REGISTRY_DATABASE_NAME,
      // A secret that Aurora's construct generates and attaches. The control plane connects with it.
      credentials: rds.Credentials.fromGeneratedSecret('bosun_admin', {
        secretName: `bosun/${stage}/registry`,
      }),
      // The Data API stays off: the registry is reached from inside the VPC only.
      enableDataApi: false,
      iamAuthentication: true,
      storageEncrypted: true,
      storageEncryptionKey: dataKey,
      backup: { retention: Duration.days(settings.retainData ? 14 : 1) },
      cloudwatchLogsExports: ['postgresql'],
      // Off in dev and demo so that `make destroy` removes the cluster; a production stage sets
      // `retainData`, which turns protection on and keeps the cluster when the stack is deleted.
      deletionProtection: settings.retainData,
      removalPolicy: removalPolicy(settings),
    });
    registry.connections.allowFrom(serviceSecurityGroup, ec2.Port.tcp(registry.clusterEndpoint.port));
    const registrySecret = registry.secret;
    if (registrySecret === undefined) throw new Error('The registry cluster has no generated secret.');
    if (!settings.retainData) {
      acknowledge(
        registry,
        'AwsSolutions-RDS10',
        'Deletion protection is off in dev and demo on purpose: the stage is deployed for a work session and removed after it (SYSTEM_DESIGN.md section 13.2), and a protected cluster would make the teardown fail and keep costing money.',
      );
    }
    acknowledge(
      registry.node.findChild('Secret'),
      'AwsSolutions-SMG4',
      'Rotation needs a function inside the VPC with a path to Secrets Manager, which this network does not have by design (no NAT gateway, no endpoints: SYSTEM_DESIGN.md section 13.2). The stage lives for a work session; a production stage adds the endpoint and turns rotation on.',
    );

    // --- Users --------------------------------------------------------------------------------------

    this.userPool = new cognito.UserPool(this, 'Users', {
      userPoolName: `${prefix}-users`,
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      signInCaseSensitive: false,
      autoVerify: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      mfa: cognito.Mfa.REQUIRED,
      mfaSecondFactor: { otp: true, sms: false },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
        tempPasswordValidity: Duration.days(3),
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      deletionProtection: settings.retainData,
      removalPolicy: removalPolicy(settings),
    });
    acknowledge(
      this.userPool,
      'AwsSolutions-COG8',
      'Threat protection needs the Plus feature plan, billed per monthly active user. The pool requires a second factor for every user and a 12-character password, which covers credential stuffing for a stage with five known users; a production stage takes the Plus plan.',
    );

    const domain = this.userPool.addDomain('HostedDomain', {
      cognitoDomain: { domainPrefix: cognitoDomainPrefix(stage, 'users', this.account) },
      managedLoginVersion: cognito.ManagedLoginVersion.CLASSIC_HOSTED_UI,
    });
    this.userPoolDomainName = `${domain.domainName}.auth.${this.region}.amazoncognito.com`;

    // The web origin is known only after the Web stack exists, and the Web stack needs this stack's load
    // balancer. `scripts/deploy.ts` therefore deploys this stack, then Web, then this stack again with the
    // origin; until then only a local development server may complete a sign-in.
    const origins = ['http://localhost:5173', ...(props.webOrigin === undefined ? [] : [props.webOrigin])];
    const webClient = this.userPool.addClient('WebClient', {
      userPoolClientName: `${prefix}-web`,
      generateSecret: false,
      // The demo runner (`demo/`) signs the demo users in without a browser: AdminInitiateAuth with
      // ADMIN_USER_PASSWORD_AUTH, then the TOTP challenge, so MFA still applies. That flow can only be called
      // with AWS credentials allowed `cognito-idp:AdminInitiateAuth` on this pool; it is IAM-gated and not
      // reachable from a browser. Only the stages the runner drives get it. Setting any flow makes the client
      // list its flows explicitly (this one and token refresh), instead of Cognito's implicit SRP and custom
      // flows, which nothing here uses: the web app signs in through the hosted pages.
      authFlows: DEMO_RUNNER_STAGES.has(stage) ? { adminUserPassword: true } : {},
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: origins.map((origin) => `${origin}${WEB_SIGN_IN_CALLBACK_PATH}`),
        logoutUrls: origins.map((origin) => `${origin}${WEB_SIGN_OUT_PATH}`),
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      idTokenValidity: Duration.hours(1),
      accessTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.hours(12),
    });

    // --- Run events and approval requests -----------------------------------------------------------

    const queueRetention = Duration.days(14);
    const deadLetterQueue = (id: string, name: string) =>
      new sqs.Queue(this, id, {
        queueName: `${name}-dlq`,
        retentionPeriod: queueRetention,
        encryption: sqs.QueueEncryption.SQS_MANAGED,
        enforceSSL: true,
      });
    const runEventDlq = deadLetterQueue('RunEventDeadLetters', runEventQueueName(stage));
    const runEventQueue = new sqs.Queue(this, 'RunEventQueue', {
      queueName: runEventQueueName(stage),
      retentionPeriod: queueRetention,
      visibilityTimeout: Duration.seconds(60),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      deadLetterQueue: { queue: runEventDlq, maxReceiveCount: 5 },
    });
    const approvalDlq = deadLetterQueue('ApprovalRequestDeadLetters', approvalRequestQueueName(stage));
    const approvalQueue = new sqs.Queue(this, 'ApprovalRequestQueue', {
      queueName: approvalRequestQueueName(stage),
      retentionPeriod: queueRetention,
      visibilityTimeout: Duration.seconds(60),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      deadLetterQueue: { queue: approvalDlq, maxReceiveCount: 5 },
    });
    approvalQueue.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'ExecutorsOpenApprovalRequests',
        principals: [new iam.AccountPrincipal(poolAccount)],
        actions: ['sqs:SendMessage'],
        resources: [approvalQueue.queueArn],
        conditions: fromExecutors,
      }),
    );

    const runEventBus = new events.EventBus(this, 'RunEventBus', { eventBusName: runEventBusName(stage) });
    runEventBus.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'ExecutorsPutRunEvents',
        principals: [new iam.AccountPrincipal(poolAccount)],
        actions: ['events:PutEvents'],
        resources: [runEventBus.eventBusArn],
        conditions: fromExecutors,
      }),
    );
    // Only events from the pool account reach the projector, which derives the tenant from the source
    // account and the emitting state machine, never from the body (§5.3).
    new events.Rule(this, 'RunEventsToProjector', {
      ruleName: `${prefix}-run-events-to-projector`,
      eventBus: runEventBus,
      eventPattern: {
        source: [RUN_EVENT_SOURCE],
        detailType: [RUN_EVENT_DETAIL_TYPE],
        account: [poolAccount],
      },
      targets: [
        new eventTargets.SqsQueue(runEventQueue, {
          deadLetterQueue: runEventDlq,
          retryAttempts: 24,
          maxEventAge: Duration.hours(6),
        }),
      ],
    });

    // --- Control plane service ----------------------------------------------------------------------

    const cluster = new ecs.Cluster(this, 'Cluster', { clusterName: `${prefix}-cell`, vpc });
    acknowledge(
      cluster,
      'AwsSolutions-ECS4',
      'Container Insights bills a set of custom metrics per cluster. The alarms here use the load balancer and ECS service metrics that are free; a production stage turns Container Insights on.',
    );

    const taskRole = new iam.Role(this, 'TaskRole', {
      roleName: controlPlaneTaskRoleName(stage),
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': `arn:aws:ecs:${this.region}:${this.account}:*` },
        },
      }),
      description: 'The control plane: registry, approvals, releases, run projector, deployer.',
    });
    registrySecret.grantRead(taskRole);
    approvalKey.grant(taskRole, 'kms:Sign', 'kms:GetPublicKey');
    manifestKey.grant(taskRole, 'kms:Sign', 'kms:GetPublicKey');
    runEventQueue.grantConsumeMessages(taskRole);
    approvalQueue.grantConsumeMessages(taskRole);
    // The only way the control plane touches a tenant slice: the three roles of the pool account (§9.2).
    // `sts:TagSession` because `starter` and `reader` sessions carry the tenant as a session tag.
    taskRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AssumePoolRoles',
        actions: ['sts:AssumeRole', 'sts:TagSession'],
        resources: CROSS_ACCOUNT_ROLES.map((role) => roleArn(poolAccount, crossAccountRoleName(stage, role))),
      }),
    );
    taskRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AssumePersonaRoles',
        // The context explorer asks as a persona of the signed-in user's tenant (§6.7). Persona roles are
        // created per tenant; each one's trust policy names this role.
        actions: ['sts:AssumeRole'],
        resources: [roleArn(poolAccount, `${resourcePrefix(stage)}-*-persona-*`)],
      }),
    );
    taskRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ManageWebhookSecrets',
        // One signing secret per webhook endpoint, created when the endpoint is created (D-028). The control
        // plane serves every tenant of the cell, so the pattern spans tenants; it never leaves this stage.
        actions: [
          'secretsmanager:CreateSecret',
          'secretsmanager:TagResource',
          'secretsmanager:GetSecretValue',
          'secretsmanager:DeleteSecret',
        ],
        resources: [
          `arn:aws:secretsmanager:${this.region}:${this.account}:secret:${webhookSecretName(stage, '*' as TenantId, '*')}`,
        ],
      }),
    );
    for (const statement of bedrockModelStatements(this, config.models)) taskRole.addToPolicy(statement);
    acknowledge(
      taskRole,
      'AwsSolutions-IAM5',
      `${MODEL_WILDCARD_REASON} Webhook signing secrets are created at run time as ${webhookSecretName(stage, '<tenant>' as TenantId, '<hook>')} in this account; the pattern stays within this stage. Persona roles are created per tenant as ${resourcePrefix(stage)}-<tenant>-persona-<persona> in the pool account; the pattern stays within that account and stage, and each role's trust policy must also name this role.`,
    );

    const serviceLogs = logGroup(this, 'ControlPlaneLogs', logGroupName(stage, 'control-plane'), settings);
    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDefinition', {
      family: `${prefix}-control-plane`,
      cpu: settings.controlPlane.cpu,
      memoryLimitMiB: settings.controlPlane.memoryMiB,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
      taskRole,
    });

    const environment: ComponentEnvironment<z.input<typeof ControlPlaneEnvSchema>> = {
      [CONTROL_PLANE_ENV.BOSUN_STAGE]: stage,
      [CONTROL_PLANE_ENV.AWS_REGION]: this.region,
      [CONTROL_PLANE_ENV.LOG_LEVEL]: 'info',
      [CONTROL_PLANE_ENV.PORT]: String(CONTROL_PLANE_PORT),
      [CONTROL_PLANE_ENV.DB_SECRET_ARN]: registrySecret.secretArn,
      [CONTROL_PLANE_ENV.DB_NAME]: REGISTRY_DATABASE_NAME,
      [CONTROL_PLANE_ENV.OIDC_ISSUER]: `https://cognito-idp.${this.region}.amazonaws.com/${this.userPool.userPoolId}`,
      [CONTROL_PLANE_ENV.OIDC_AUDIENCE]: webClient.userPoolClientId,
      [CONTROL_PLANE_ENV.POOL_ACCOUNT_ID]: poolAccount,
      [CONTROL_PLANE_ENV.APPROVAL_KEY_ARN]: approvalKey.keyArn,
      [CONTROL_PLANE_ENV.MANIFEST_KEY_ARN]: manifestKey.keyArn,
      [CONTROL_PLANE_ENV.RUN_EVENT_QUEUE_URL]: runEventQueue.queueUrl,
      [CONTROL_PLANE_ENV.APPROVAL_REQUEST_QUEUE_URL]: approvalQueue.queueUrl,
      [CONTROL_PLANE_ENV.MODEL_EXTRACT_ID]: config.models.extract.modelId,
      [CONTROL_PLANE_ENV.MODEL_EXTRACT_FALLBACK_ID]: config.models.extract.fallbackModelId,
      [CONTROL_PLANE_ENV.MODEL_AGENT_ID]: config.models.agent.modelId,
      [CONTROL_PLANE_ENV.MODEL_AGENT_FALLBACK_ID]: config.models.agent.fallbackModelId,
    };

    const repository = ecr.Repository.fromRepositoryName(
      this,
      'ControlPlaneRepository',
      ecrRepositoryName(stage, 'control-plane'),
    );
    const healthUrl = `http://127.0.0.1:${CONTROL_PLANE_PORT}${CONTROL_PLANE_HEALTH_PATH}`;
    taskDefinition.addContainer('control-plane', {
      containerName: 'control-plane',
      // By digest, so that a rollback is exact (D-016).
      image: ecs.ContainerImage.fromEcrRepository(repository, props.controlPlaneImageDigest),
      environment,
      portMappings: [{ containerPort: CONTROL_PLANE_PORT }],
      logging: ecs.LogDrivers.awsLogs({ logGroup: serviceLogs, streamPrefix: 'control-plane' }),
      readonlyRootFilesystem: true,
      // The image is a Node.js image without curl; Node's own fetch does the check.
      healthCheck: {
        command: [
          'CMD',
          'node',
          '-e',
          `fetch('${healthUrl}').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))`,
        ],
        interval: Duration.seconds(30),
        timeout: Duration.seconds(5),
        retries: 3,
        startPeriod: Duration.seconds(60),
      },
    });
    acknowledge(
      taskDefinition,
      'AwsSolutions-ECS2',
      'The environment holds names, ARNs, URLs and model ids from the stage configuration, as the deployment contract defines them. No value is a secret: the database password is read at run time from the secret whose ARN is passed.',
    );
    const executionRole = taskDefinition.obtainExecutionRole();
    acknowledge(
      executionRole,
      'AwsSolutions-IAM5',
      'ecr:GetAuthorizationToken has no resource type and requires Resource "*". Pulling is limited to the control-plane repository and writing to the one log group.',
    );

    const service = new ecs.FargateService(this, 'ControlPlane', {
      serviceName: 'control-plane',
      cluster,
      taskDefinition,
      desiredCount: settings.controlPlane.desiredCount,
      // No NAT gateway: the public address is the tasks' way out. Nothing is admitted in but the load balancer.
      assignPublicIp: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroups: [serviceSecurityGroup],
      circuitBreaker: { enable: true, rollback: true },
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      // How long ECS ignores the load balancer's verdict on a new task, which is not ready until it has migrated
      // the registry. Worst case on a stage whose Aurora is paused: about 20 s to start and listen; the first
      // connection wakes the cluster (15-30 s) and fails after its 5 s connect time-out, the next attempt follows
      // 10 s later, then the migration, so ready by about 75 s; the target group then needs two passing checks
      // 30 s apart, healthy by about 135 s. 180 s leaves a margin. A task that never gets ready is replaced after
      // it. After three such tasks the circuit breaker fails the deployment: an update rolls back to the previous
      // one, failing the stack and `make deploy`; a first deployment has nothing to roll back to, so it is marked
      // failed and no more tasks start (D-039).
      healthCheckGracePeriod: Duration.seconds(180),
      enableExecuteCommand: false,
    });

    this.loadBalancer = new elbv2.ApplicationLoadBalancer(this, 'LoadBalancer', {
      loadBalancerName: `${prefix}-cell`,
      vpc,
      internetFacing: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      // Above CloudFront's 60 s origin read time-out, so an open event stream is closed by one party only.
      idleTimeout: Duration.seconds(120),
      dropInvalidHeaderFields: true,
    });
    this.loadBalancer.logAccessLogs(this.logBucket, 'load-balancer');
    // CloudFront reaches an internal load balancer through network interfaces it places in these subnets.
    // Their security group does not exist before the VPC origin does, so the rule names the VPC's range:
    // nothing else in this VPC can originate a connection except the tasks themselves.
    this.loadBalancer.connections.allowFrom(
      ec2.Peer.ipv4(VPC_CIDR),
      ec2.Port.tcp(80),
      'CloudFront VPC origin interfaces',
    );
    // HTTP inside the VPC: without a domain name of our own there is no certificate the load balancer
    // could present. Viewers use TLS to CloudFront, and CloudFront reaches this listener privately.
    const listener = this.loadBalancer.addListener('Http', {
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      open: false,
    });
    const targetGroup = listener.addTargets('ControlPlane', {
      port: CONTROL_PLANE_PORT,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [service],
      deregistrationDelay: Duration.seconds(15),
      // Readiness, not liveness: a task whose migrations never succeed takes no traffic while another task is
      // ready, and never completes a deployment. With no ready task the load balancer routes to all of them (it
      // fails open), as on a first deployment, which nothing outside the VPC can reach yet (D-039). `/readyz`
      // stays 200 once ready, so a registry outage does not mark every task unhealthy.
      healthCheck: {
        path: CONTROL_PLANE_READY_PATH,
        healthyHttpCodes: '200',
        interval: Duration.seconds(30),
        timeout: Duration.seconds(5),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
    });

    // --- Alarms and dashboard (§10.1, for what these resources can measure) -------------------------

    const alarmTopic = new sns.Topic(this, 'Alarms', {
      topicName: `${prefix}-cell-alarms`,
      displayName: `Bosun ${stage} cell alarms`,
      masterKey: dataKey,
      enforceSSL: true,
    });
    alarmTopic.addSubscription(new subscriptions.EmailSubscription(config.ownerEmail));
    dataKey.grant(
      new iam.ServicePrincipal('cloudwatch.amazonaws.com'),
      'kms:Decrypt',
      'kms:GenerateDataKey*',
    );
    const alarmAction = new cloudwatchActions.SnsAction(alarmTopic);

    const period = Duration.minutes(5);
    const alarm = (
      id: string,
      description: string,
      props: Omit<cloudwatch.AlarmProps, 'alarmDescription'>,
    ) => {
      const created = new cloudwatch.Alarm(this, id, {
        alarmName: `${prefix}-cell-${id}`,
        alarmDescription: description,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        ...props,
      });
      created.addAlarmAction(alarmAction);
      return created;
    };

    const requests = this.loadBalancer.metrics.requestCount({ period, statistic: 'Sum' });
    const errors5xx = new cloudwatch.MathExpression({
      expression: 'elb5xx + target5xx',
      usingMetrics: {
        elb5xx: this.loadBalancer.metrics.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT, {
          period,
          statistic: 'Sum',
        }),
        target5xx: this.loadBalancer.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, {
          period,
          statistic: 'Sum',
        }),
      },
      label: 'API 5xx',
      period,
    });
    const errorRate = new cloudwatch.MathExpression({
      // Availability objective 99.9 %: the alarm fires when more than 1 % of requests fail over ten minutes.
      expression: 'IF(requests > 0, 100 * errors / requests, 0)',
      usingMetrics: { requests, errors: errors5xx },
      label: 'API 5xx rate (%)',
      period,
    });
    const p99 = this.loadBalancer.metrics.targetResponseTime({ period, statistic: 'p99' });
    const unhealthy = targetGroup.metrics.unhealthyHostCount({
      period: Duration.minutes(1),
      statistic: 'Maximum',
    });
    const healthy = targetGroup.metrics.healthyHostCount({
      period: Duration.minutes(1),
      statistic: 'Minimum',
    });
    const runEventAge = runEventQueue.metricApproximateAgeOfOldestMessage({ period, statistic: 'Maximum' });
    const approvalAge = approvalQueue.metricApproximateAgeOfOldestMessage({ period, statistic: 'Maximum' });
    const runEventDead = runEventDlq.metricApproximateNumberOfMessagesVisible({
      period,
      statistic: 'Maximum',
    });
    const approvalDead = approvalDlq.metricApproximateNumberOfMessagesVisible({
      period,
      statistic: 'Maximum',
    });
    const acuUtilization = registry.metric('ACUUtilization', { period, statistic: 'Average' });
    const capacity = registry.metric('ServerlessDatabaseCapacity', { period, statistic: 'Maximum' });
    const cpu = service.metricCpuUtilization({ period });
    const memory = service.metricMemoryUtilization({ period });

    alarm(
      'api-5xx-rate',
      'More than 1 % of control API requests fail with 5xx (objective: 99.9 % availability).',
      {
        metric: errorRate,
        threshold: 1,
        evaluationPeriods: 2,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      },
    );
    alarm('api-p99-latency', 'p99 response time of the control API is above 2 s.', {
      metric: p99,
      threshold: 2,
      evaluationPeriods: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
    });
    alarm('tasks-unhealthy', 'A control-plane task fails its health check.', {
      metric: unhealthy,
      threshold: 0,
      evaluationPeriods: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
    });
    alarm('tasks-none-healthy', 'No healthy control-plane task: the API is down.', {
      metric: healthy,
      threshold: 1,
      evaluationPeriods: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    alarm(
      'run-event-queue-age',
      'Run events wait more than 5 minutes for the projector: run views are stale.',
      {
        metric: runEventAge,
        threshold: 300,
        evaluationPeriods: 2,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      },
    );
    alarm('approval-queue-age', 'Approval requests wait more than 5 minutes to be opened.', {
      metric: approvalAge,
      threshold: 300,
      evaluationPeriods: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
    });
    alarm('run-event-dead-letters', 'A run event could not be projected and is in the dead-letter queue.', {
      metric: runEventDead,
      threshold: 0,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
    });
    alarm(
      'approval-dead-letters',
      'An approval request could not be opened and is in the dead-letter queue.',
      {
        metric: approvalDead,
        threshold: 0,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      },
    );
    alarm('registry-capacity', 'The registry runs above 90 % of its maximum capacity.', {
      metric: acuUtilization,
      threshold: 90,
      evaluationPeriods: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
    });
    alarm('service-memory', 'Control-plane memory is above 85 %.', {
      metric: memory,
      threshold: 85,
      evaluationPeriods: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
    });

    const graph = (title: string, left: cloudwatch.IMetric[], width = 8) =>
      new cloudwatch.GraphWidget({ title, left, width, height: 6 });
    new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: `${prefix}-cell`,
      widgets: [
        [
          graph('Control API: requests and 5xx', [requests, errors5xx]),
          graph('Control API: 5xx rate (%)', [errorRate]),
          graph('Control API: p99 response time (s)', [p99]),
        ],
        [
          graph('Tasks: healthy and unhealthy', [healthy, unhealthy]),
          graph('Tasks: CPU and memory (%)', [cpu, memory]),
          graph('Registry: capacity (ACU) and utilisation (%)', [capacity, acuUtilization]),
        ],
        [
          graph('Queues: age of oldest message (s)', [runEventAge, approvalAge], 12),
          graph('Dead-letter queues: messages', [runEventDead, approvalDead], 12),
        ],
      ],
    });

    // --- Outputs read by `scripts/deploy.ts` --------------------------------------------------------

    new CfnOutput(this, 'UserPoolId', { value: this.userPool.userPoolId });
    new CfnOutput(this, 'WebClientId', { value: webClient.userPoolClientId });
    new CfnOutput(this, 'UserPoolDomain', { value: this.userPoolDomainName });
    new CfnOutput(this, 'RunContextKeyId', { value: runContextKey.keyId });
    new CfnOutput(this, 'ApprovalKeyId', { value: approvalKey.keyId });
    new CfnOutput(this, 'ManifestKeyId', { value: manifestKey.keyId });
    new CfnOutput(this, 'RunEventBusArn', { value: runEventBus.eventBusArn });
    new CfnOutput(this, 'RunEventQueueUrl', { value: runEventQueue.queueUrl });
    new CfnOutput(this, 'ApprovalRequestQueueUrl', { value: approvalQueue.queueUrl });
    new CfnOutput(this, 'RegistrySecretArn', { value: registrySecret.secretArn });
    new CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new CfnOutput(this, 'ServiceName', { value: service.serviceName });
    new CfnOutput(this, 'TaskDefinitionArn', { value: taskDefinition.taskDefinitionArn });
    new CfnOutput(this, 'ServiceSecurityGroupId', { value: serviceSecurityGroup.securityGroupId });
    new CfnOutput(this, 'ServiceSubnetIds', {
      value: vpc.publicSubnets.map((subnet) => subnet.subnetId).join(','),
    });
    new CfnOutput(this, 'LoadBalancerDnsName', { value: this.loadBalancer.loadBalancerDnsName });
    new CfnOutput(this, 'LogBucketName', { value: this.logBucket.bucketName });
  }
}
