import { Annotations, CfnOutput, Duration, Fn, RemovalPolicy, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as appscaling from 'aws-cdk-lib/aws-applicationautoscaling';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';
import type { StageConfig } from './config';

export interface PlatformStackProps extends StackProps {
  config: StageConfig;
  /** Container image for API, worker and one-off tasks (built from the repository Dockerfile by bin/app.ts). */
  image: ecs.ContainerImage;
  /** Built web app (packages/web/dist). Omit to deploy infrastructure without uploading the SPA. */
  webDist?: string;
  /** Name prefix for tenant connector secrets in Secrets Manager. */
  secretsPrefix?: string;
  /** Bedrock foundation-model id pattern the tasks may invoke (IAM resource), e.g. "amazon.nova-*". */
  bedrockModelPattern?: string;
  bedrockSmallModelId?: string;
  bedrockLargeModelId?: string;
  /** Aurora PostgreSQL engine version, e.g. "16.13". Check availability in the target Region first. */
  auroraPostgresVersion?: string;
  /** Managed prefix list id of CloudFront origin-facing IPs in this Region (restricts the ALB security group). */
  cloudFrontPrefixListId?: string;
  /** Existing CloudFront-scope AWS WAF web ACL ARN (must be created in us-east-1). */
  webAclArn?: string;
  /** Custom domain for the distribution, with an ACM certificate ARN from us-east-1 (CloudFront requirement). */
  domainName?: string;
  certificateArn?: string;
  /** E-mail address subscribed to the alarm topic. */
  alarmEmail?: string;
  /** Extra OAuth callback URLs (e.g. http://localhost:5173/auth/callback for local development against Cognito). */
  extraCallbackUrls?: string[];
}

/**
 * The POC's AWS footprint in one stack (pool isolation tier): edge (CloudFront + S3 + Cognito), API and worker on
 * ECS Fargate behind an ALB, Aurora PostgreSQL Serverless v2 with RLS, S3 for documents, Secrets Manager for tenant
 * connector credentials, KMS, CloudWatch. A silo tenant is the same stack deployed again with its own config.
 */
export class PlatformStack extends Stack {
  constructor(scope: Construct, id: string, props: PlatformStackProps) {
    super(scope, id, props);
    const cfg = props.config;
    const prefix = props.secretsPrefix ?? 'agentic-platform';
    const removal = cfg.removalPolicy;
    const ephemeral = removal === RemovalPolicy.DESTROY;
    Tags.of(this).add('Project', 'agentic-platform');
    Tags.of(this).add('Stage', cfg.stage);

    // ------------------------------------------------------------------------------------------------- network
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: cfg.natGateways,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'app', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
        { name: 'data', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
      gatewayEndpoints: { S3: { service: ec2.GatewayVpcEndpointAwsService.S3 } },
      flowLogs: {
        rejected: {
          destination: ec2.FlowLogDestination.toCloudWatchLogs(
            new logs.LogGroup(this, 'FlowLogs', { retention: cfg.logRetentionDays as logs.RetentionDays, removalPolicy: removal }),
          ),
          trafficType: ec2.FlowLogTrafficType.REJECT,
        },
      },
    });
    if (cfg.interfaceEndpoints) {
      const endpoints: Array<[string, ec2.InterfaceVpcEndpointAwsService]> = [
        ['SecretsManager', ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER],
        ['Kms', ec2.InterfaceVpcEndpointAwsService.KMS],
        ['BedrockRuntime', ec2.InterfaceVpcEndpointAwsService.BEDROCK_RUNTIME],
        ['EcrApi', ec2.InterfaceVpcEndpointAwsService.ECR],
        ['EcrDocker', ec2.InterfaceVpcEndpointAwsService.ECR_DOCKER],
        ['Logs', ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS],
      ];
      for (const [name, service] of endpoints) vpc.addInterfaceEndpoint(name, { service, subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS } });
    }

    // ----------------------------------------------------------------------------------------------- keys + data
    const dataKey = new kms.Key(this, 'DataKey', { description: 'Aurora storage and document bucket', enableKeyRotation: true, removalPolicy: removal });
    const secretsKey = new kms.Key(this, 'SecretsKey', { description: 'Tenant connector credentials and platform secrets', enableKeyRotation: true, removalPolicy: removal });

    const dbSg = new ec2.SecurityGroup(this, 'DbSg', { vpc, description: 'Aurora: ingress from app tasks only', allowAllOutbound: false });
    const engineVersion = props.auroraPostgresVersion
      ? rds.AuroraPostgresEngineVersion.of(props.auroraPostgresVersion, props.auroraPostgresVersion.split('.')[0])
      : rds.AuroraPostgresEngineVersion.VER_16_13;
    const engine = rds.DatabaseClusterEngine.auroraPostgres({ version: engineVersion });
    const db = new rds.DatabaseCluster(this, 'Db', {
      engine,
      credentials: rds.Credentials.fromGeneratedSecret('platform_admin', { encryptionKey: secretsKey }),
      defaultDatabaseName: 'platform',
      writer: rds.ClusterInstance.serverlessV2('writer'),
      readers: Array.from({ length: cfg.auroraReaders }, (_, i) => rds.ClusterInstance.serverlessV2(`reader${i + 1}`, { scaleWithWriter: true })),
      serverlessV2MinCapacity: cfg.auroraMinAcu,
      serverlessV2MaxCapacity: cfg.auroraMaxAcu,
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [dbSg],
      storageEncrypted: true,
      storageEncryptionKey: dataKey,
      parameterGroup: new rds.ParameterGroup(this, 'DbParams', {
        engine,
        parameters: { 'rds.force_ssl': '1', log_min_duration_statement: '1000' },
      }),
      backup: { retention: Duration.days(cfg.backupRetentionDays), preferredWindow: '01:00-02:00' },
      cloudwatchLogsExports: ['postgresql'],
      cloudwatchLogsRetention: cfg.logRetentionDays as logs.RetentionDays,
      deletionProtection: cfg.deletionProtection,
      removalPolicy: ephemeral ? RemovalPolicy.DESTROY : RemovalPolicy.SNAPSHOT,
    });

    const accessLogs = new s3.Bucket(this, 'AccessLogs', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.OBJECT_WRITER, // CloudFront standard logging writes with ACLs
      lifecycleRules: [{ expiration: Duration.days(cfg.logRetentionDays) }],
      removalPolicy: removal,
      autoDeleteObjects: ephemeral,
    });
    const documents = new s3.Bucket(this, 'Documents', {
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: dataKey,
      bucketKeyEnabled: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: true,
      serverAccessLogsBucket: accessLogs,
      serverAccessLogsPrefix: 'documents/',
      lifecycleRules: [{ noncurrentVersionExpiration: Duration.days(30), abortIncompleteMultipartUploadAfter: Duration.days(7) }],
      removalPolicy: removal,
      autoDeleteObjects: ephemeral,
    });
    const site = new s3.Bucket(this, 'Web', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const jwtSecret = new secretsmanager.Secret(this, 'JwtSecret', {
      description: 'HS256 key for platform-issued tokens',
      encryptionKey: secretsKey,
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
    });
    const originVerify = new secretsmanager.Secret(this, 'OriginVerify', {
      description: 'Shared header value: the ALB only serves requests that came through CloudFront',
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
    });

    // ------------------------------------------------------------------------------------------------ load balancer
    const albSg = new ec2.SecurityGroup(this, 'AlbSg', { vpc, description: 'ALB: HTTP from CloudFront', allowAllOutbound: false });
    if (props.cloudFrontPrefixListId) albSg.addIngressRule(ec2.Peer.prefixList(props.cloudFrontPrefixListId), ec2.Port.tcp(80), 'CloudFront origin-facing');
    else albSg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'Any (requests without the CloudFront origin header get 403)');
    const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      vpc,
      internetFacing: true,
      securityGroup: albSg,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      dropInvalidHeaderFields: true,
    });
    alb.logAccessLogs(accessLogs, 'alb');
    const listener = alb.addListener('Http', {
      port: 80,
      open: false,
      defaultAction: elbv2.ListenerAction.fixedResponse(403, { contentType: 'text/plain', messageBody: 'Forbidden' }),
    });

    // ----------------------------------------------------------------------------------------------------- edge
    const albOrigin = new origins.LoadBalancerV2Origin(alb, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
      customHeaders: { 'X-Origin-Verify': originVerify.secretValue.unsafeUnwrap() },
      readTimeout: Duration.seconds(60),
    });
    const securityHeaders = new cloudfront.ResponseHeadersPolicy(this, 'SecurityHeaders', {
      securityHeadersBehavior: {
        strictTransportSecurity: { accessControlMaxAge: Duration.days(365), includeSubdomains: true, override: true },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN, override: true },
        contentSecurityPolicy: {
          contentSecurityPolicy:
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://*.amazoncognito.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self' https://*.amazoncognito.com",
          override: true,
        },
      },
    });
    const spaRewrite = new cloudfront.Function(this, 'SpaRewrite', {
      comment: 'Serve index.html for client-side routes (paths without a file extension)',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(
        "function handler(event) { var r = event.request; if (r.uri.indexOf('.') === -1) { r.uri = '/index.html'; } return r; }",
      ),
    });
    const apiBehavior: cloudfront.BehaviorOptions = {
      origin: albOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      responseHeadersPolicy: securityHeaders,
    };
    const distribution = new cloudfront.Distribution(this, 'Cdn', {
      comment: `agentic-platform ${cfg.stage}`,
      defaultRootObject: 'index.html',
      // With the default *.cloudfront.net certificate the TLS policy is fixed by CloudFront; a custom domain lets us
      // require TLS 1.2+.
      ...(props.domainName && props.certificateArn
        ? {
            domainNames: [props.domainName],
            certificate: acm.Certificate.fromCertificateArn(this, 'Certificate', props.certificateArn),
            minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
          }
        : {}),
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      enableLogging: true,
      logBucket: accessLogs,
      logFilePrefix: 'cloudfront/',
      webAclId: props.webAclArn,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(site),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: securityHeaders,
        functionAssociations: [{ function: spaRewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
      },
      additionalBehaviors: { '/api/*': apiBehavior, '/hooks/*': apiBehavior, '/healthz': apiBehavior },
    });
    const publicUrl = `https://${props.domainName ?? distribution.distributionDomainName}`;
    if (props.webDist) {
      new s3deploy.BucketDeployment(this, 'WebDeploy', {
        sources: [s3deploy.Source.asset(props.webDist)],
        destinationBucket: site,
        distribution,
        distributionPaths: ['/index.html'],
      });
    } else {
      Annotations.of(this).addWarningV2('web:not-deployed', 'packages/web/dist not found: build the web app (npm run build -w @platform/web) before deploying.');
    }

    // ------------------------------------------------------------------------------------------------- identity
    const userPool = new cognito.UserPool(this, 'Users', {
      selfSignUpEnabled: false, // users are invited by an organization admin, then created in the IdP
      signInAliases: { email: true },
      autoVerify: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      passwordPolicy: { minLength: 12, requireDigits: true, requireLowercase: true, requireUppercase: true, requireSymbols: true },
      mfa: cognito.Mfa.OPTIONAL,
      mfaSecondFactor: { otp: true, sms: false },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      deletionProtection: cfg.deletionProtection,
      removalPolicy: removal,
    });
    const stackSuffix = Fn.select(0, Fn.split('-', Fn.select(2, Fn.split('/', this.stackId))));
    const domain = userPool.addDomain('Domain', { cognitoDomain: { domainPrefix: Fn.join('-', ['aop', cfg.stage, stackSuffix]) } });
    const webClient = userPool.addClient('Web', {
      generateSecret: false, // public SPA client: authorization code + PKCE
      preventUserExistenceErrors: true,
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: [`${publicUrl}/auth/callback`, ...(props.extraCallbackUrls ?? [])],
        logoutUrls: [`${publicUrl}/`],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      idTokenValidity: Duration.hours(1),
      accessTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(1),
    });

    // ------------------------------------------------------------------------------------------------- compute
    const cluster = new ecs.Cluster(this, 'Cluster', { vpc, containerInsightsV2: ecs.ContainerInsights.ENHANCED });
    const appSg = new ec2.SecurityGroup(this, 'AppSg', { vpc, description: 'API and worker tasks', allowAllOutbound: true });
    db.connections.allowDefaultPortFrom(appSg, 'app tasks');

    const environment: Record<string, string> = {
      NODE_ENV: 'production',
      STAGE: cfg.stage,
      AUTH_MODE: 'oidc',
      OIDC_ISSUER: `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`,
      OIDC_AUDIENCE: webClient.userPoolClientId,
      OIDC_CLIENT_ID: webClient.userPoolClientId,
      OIDC_AUTHORIZE_URL: `${domain.baseUrl()}/oauth2/authorize`,
      OIDC_TOKEN_URL: `${domain.baseUrl()}/oauth2/token`,
      PUBLIC_BASE_URL: publicUrl,
      CORS_ORIGIN: publicUrl,
      MODEL_PROVIDER: 'bedrock',
      BEDROCK_REGION: this.region,
      ...(props.bedrockSmallModelId ? { BEDROCK_SMALL_MODEL_ID: props.bedrockSmallModelId } : {}),
      ...(props.bedrockLargeModelId ? { BEDROCK_LARGE_MODEL_ID: props.bedrockLargeModelId } : {}),
      SECRETS_BACKEND: 'aws',
      SECRETS_PREFIX: prefix,
      SECRETS_KMS_KEY_ID: secretsKey.keyArn,
      S3_BUCKET: documents.bucketName,
      S3_KMS_KEY_ID: dataKey.keyArn,
      DB_NAME: 'platform',
      DB_SSL: 'true',
      DB_POOL_SIZE: '10',
      AUTO_MIGRATE: 'true', // advisory-locked; the migrate task exists for expand/contract steps run ahead of a deploy
      SEED_DEMO: 'false',
      LOG_LEVEL: 'info',
    };
    const secrets: Record<string, ecs.Secret> = {
      DB_HOST: ecs.Secret.fromSecretsManager(db.secret!, 'host'),
      DB_PORT: ecs.Secret.fromSecretsManager(db.secret!, 'port'),
      DB_USER: ecs.Secret.fromSecretsManager(db.secret!, 'username'),
      DB_PASSWORD: ecs.Secret.fromSecretsManager(db.secret!, 'password'),
      JWT_SECRET: ecs.Secret.fromSecretsManager(jwtSecret),
    };

    const tenantSecretArn = `arn:${this.partition}:secretsmanager:${this.region}:${this.account}:secret:${prefix}/tenants/*`;
    const grantRuntime = (role: iam.IRole, canCreateSecrets: boolean) => {
      // Tenant connector credentials: only under <prefix>/tenants/, only secrets carrying a TenantId tag. The
      // application additionally checks that the path matches the calling tenant before every read.
      role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
          resources: [tenantSecretArn],
          conditions: { Null: { 'secretsmanager:ResourceTag/TenantId': 'false' } },
        }),
      );
      if (canCreateSecrets) {
        role.addToPrincipalPolicy(
          new iam.PolicyStatement({
            actions: ['secretsmanager:CreateSecret', 'secretsmanager:TagResource'],
            resources: [tenantSecretArn],
            conditions: { Null: { 'aws:RequestTag/TenantId': 'false' } },
          }),
        );
        secretsKey.grantEncryptDecrypt(role);
      } else {
        secretsKey.grantDecrypt(role);
      }
      documents.grantReadWrite(role, 'tenants/*');
      role.addToPrincipalPolicy(
        new iam.PolicyStatement({
          actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
          // Data residency: foundation models only in the Regions an EU cross-Region inference profile may route to,
          // never `*` (which would let a misconfigured model id send tenant data outside the EU).
          resources: [
            ...cfg.bedrockRegions.map((r) => `arn:${this.partition}:bedrock:${r}::foundation-model/${props.bedrockModelPattern ?? 'amazon.nova-*'}`),
            `arn:${this.partition}:bedrock:${this.region}:${this.account}:inference-profile/eu.*`,
          ],
        }),
      );
    };

    const healthCheck: ecs.HealthCheck = {
      command: ['CMD-SHELL', "node -e \"fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""],
      interval: Duration.seconds(15),
      timeout: Duration.seconds(5),
      retries: 3,
      startPeriod: Duration.seconds(60),
    };
    const runtimePlatform = { cpuArchitecture: ecs.CpuArchitecture.ARM64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX };

    // API service
    const apiTask = new ecs.FargateTaskDefinition(this, 'ApiTask', { cpu: cfg.apiCpu, memoryLimitMiB: cfg.apiMemoryMiB, runtimePlatform });
    grantRuntime(apiTask.taskRole, true);
    apiTask.addContainer('api', {
      image: props.image,
      environment: { ...environment, ROLE: 'api' },
      secrets,
      portMappings: [{ containerPort: 8080 }],
      healthCheck,
      stopTimeout: Duration.seconds(60),
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'api', logGroup: new logs.LogGroup(this, 'ApiLogs', { retention: cfg.logRetentionDays as logs.RetentionDays, removalPolicy: removal }) }),
    });
    const apiService = new ecs.FargateService(this, 'ApiService', {
      cluster,
      taskDefinition: apiTask,
      desiredCount: cfg.apiMinTasks,
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { enable: true, rollback: true },
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [appSg],
      healthCheckGracePeriod: Duration.seconds(90),
    });
    const apiTargets = new elbv2.ApplicationTargetGroup(this, 'ApiTargets', {
      vpc,
      port: 8080,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      targets: [apiService],
      healthCheck: { path: '/healthz', healthyHttpCodes: '200', interval: Duration.seconds(15), healthyThresholdCount: 2 },
      deregistrationDelay: Duration.seconds(30),
    });
    listener.addAction('FromCloudFront', {
      priority: 10,
      conditions: [elbv2.ListenerCondition.httpHeader('X-Origin-Verify', [originVerify.secretValue.unsafeUnwrap()])],
      action: elbv2.ListenerAction.forward([apiTargets]),
    });
    apiService.connections.allowFrom(albSg, ec2.Port.tcp(8080), 'ALB to API');
    const apiScaling = apiService.autoScaleTaskCount({ minCapacity: cfg.apiMinTasks, maxCapacity: cfg.apiMaxTasks });
    apiScaling.scaleOnCpuUtilization('Cpu', { targetUtilizationPercent: 60 });
    apiScaling.scaleOnRequestCount('Requests', { requestsPerTarget: 600, targetGroup: apiTargets });

    // Worker service: advances workflow runs from the Postgres work queue (lease-based, horizontally scalable).
    const workerTask = new ecs.FargateTaskDefinition(this, 'WorkerTask', { cpu: cfg.workerCpu, memoryLimitMiB: cfg.workerMemoryMiB, runtimePlatform });
    grantRuntime(workerTask.taskRole, false);
    workerTask.addContainer('worker', {
      image: props.image,
      environment: { ...environment, ROLE: 'worker', WORKER_POLL_MS: '1000', WORKER_LEASE_MS: '60000' },
      secrets,
      healthCheck, // worker-only processes serve a loopback /healthz that fails when the claim loop stalls
      stopTimeout: Duration.seconds(90),
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'worker', logGroup: new logs.LogGroup(this, 'WorkerLogs', { retention: cfg.logRetentionDays as logs.RetentionDays, removalPolicy: removal }) }),
    });
    const workerService = new ecs.FargateService(this, 'WorkerService', {
      cluster,
      taskDefinition: workerTask,
      desiredCount: cfg.workerMinTasks,
      minHealthyPercent: 50,
      maxHealthyPercent: 200,
      circuitBreaker: { enable: true, rollback: true },
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [appSg],
    });
    const workerScaling = workerService.autoScaleTaskCount({ minCapacity: cfg.workerMinTasks, maxCapacity: cfg.workerMaxTasks });
    workerScaling.scaleOnCpuUtilization('Cpu', { targetUtilizationPercent: 60 });
    // Work waits on model and connector I/O, so CPU under-reports load: also scale out on queue age.
    workerScaling.scaleOnMetric('QueueAge', {
      metric: new cloudwatch.Metric({ namespace: 'AgenticPlatform', metricName: 'QueueAgeSeconds', dimensionsMap: { Stage: cfg.stage }, statistic: 'Maximum', period: Duration.minutes(1) }),
      // Scale-out only: scale-in stays with the CPU policy, so the two never fight over an empty queue.
      scalingSteps: [
        { upper: 60, change: 0 },
        { lower: 60, change: +1 },
        { lower: 180, change: +3 },
      ],
      adjustmentType: appscaling.AdjustmentType.CHANGE_IN_CAPACITY,
      cooldown: Duration.minutes(2),
    });

    // One-off operations task (migrations, tenant provisioning): `aws ecs run-task` with a command override.
    const opsTask = new ecs.FargateTaskDefinition(this, 'OpsTask', { cpu: 256, memoryLimitMiB: 512, runtimePlatform });
    opsTask.addContainer('ops', {
      image: props.image,
      environment: { ...environment, ROLE: 'ops' },
      secrets,
      command: ['node', 'packages/api/dist/migrate.js'],
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'ops', logGroup: new logs.LogGroup(this, 'OpsLogs', { retention: cfg.logRetentionDays as logs.RetentionDays, removalPolicy: removal }) }),
    });

    // ------------------------------------------------------------------------------------------- observability
    const alarmTopic = new sns.Topic(this, 'Alarms', { enforceSSL: true }); // alarm states only, no tenant data
    if (props.alarmEmail) alarmTopic.addSubscription(new subs.EmailSubscription(props.alarmEmail));
    const notify = new cwActions.SnsAction(alarmTopic);
    const alarm = (id: string, metric: cloudwatch.IMetric, threshold: number, description: string, periods = 3) =>
      new cloudwatch.Alarm(this, id, {
        metric,
        threshold,
        evaluationPeriods: periods,
        alarmDescription: description,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      }).addAlarmAction(notify);
    const api5xx = apiTargets.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, { period: Duration.minutes(1), statistic: 'Sum' });
    const apiP99 = apiTargets.metrics.targetResponseTime({ period: Duration.minutes(1), statistic: 'p99' });
    const unhealthy = apiTargets.metrics.unhealthyHostCount({ period: Duration.minutes(1) });
    const dbCpu = db.metricCPUUtilization({ period: Duration.minutes(5) });
    const dbAcu = db.metric('ACUUtilization', { period: Duration.minutes(5), statistic: 'Average' });
    alarm('Api5xx', api5xx, 10, 'API returned more than 10 5xx responses per minute');
    alarm('ApiLatencyP99', apiP99, 2, 'API p99 latency above 2 s');
    alarm('ApiUnhealthy', unhealthy, 0, 'API targets failing health checks', 2);
    alarm('DbCpu', dbCpu, 80, 'Aurora CPU above 80 %');
    alarm('DbAcu', dbAcu, 90, 'Aurora Serverless v2 close to max ACU: raise auroraMaxAcu or investigate load');
    const queueAge = new cloudwatch.Metric({
      namespace: 'AgenticPlatform',
      metricName: 'QueueAgeSeconds',
      dimensionsMap: { Stage: cfg.stage },
      statistic: 'Maximum',
      period: Duration.minutes(1),
    });
    alarm('QueueAge', queueAge, cfg.queueAgeAlarmSeconds, 'Oldest claimable work item is waiting too long: workers stalled or under-provisioned', 5);
    alarm('WorkerCpu', workerService.metricCpuUtilization({ period: Duration.minutes(5) }), 85, 'Workers saturated: raise workerMaxTasks');
    new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: `agentic-platform-${cfg.stage}`,
      widgets: [
        [
          new cloudwatch.GraphWidget({ title: 'API requests and 5xx', left: [apiTargets.metrics.requestCount({ period: Duration.minutes(1) })], right: [api5xx] }),
          new cloudwatch.GraphWidget({ title: 'API latency p99 (s)', left: [apiP99] }),
        ],
        [
          new cloudwatch.GraphWidget({ title: 'ECS CPU %', left: [apiService.metricCpuUtilization(), workerService.metricCpuUtilization()] }),
          new cloudwatch.GraphWidget({ title: 'Aurora CPU % / ACU %', left: [dbCpu], right: [dbAcu] }),
        ],
      ],
    });

    // ------------------------------------------------------------------------------------------------- outputs
    new CfnOutput(this, 'Url', { value: publicUrl });
    new CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new CfnOutput(this, 'OpsTaskDefinition', { value: opsTask.taskDefinitionArn });
    new CfnOutput(this, 'AppSecurityGroup', { value: appSg.securityGroupId });
    new CfnOutput(this, 'AppSubnets', { value: vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }).subnetIds.join(',') });
    new CfnOutput(this, 'DocumentsBucket', { value: documents.bucketName });
    new CfnOutput(this, 'AlarmTopic', { value: alarmTopic.topicArn });
  }
}
