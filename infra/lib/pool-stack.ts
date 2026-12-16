import {
  CALL_RECORDING_FAILED_METRIC,
  cellIssuer,
  crossAccountRoleName,
  dataBucketName,
  ENVIRONMENTS,
  type Environment,
  EXECUTOR_ENV,
  EXECUTOR_FUNCTION_TIMEOUT_SECONDS,
  type ExecutorEnvSchema,
  kmsAliases,
  LEDGER_KEY_ATTRIBUTES,
  ledgerTableName,
  logGroupName,
  resourcePrefix,
  roleArn,
  stepStoreTableName,
  TAG_KEYS,
  tenantSessionRoleName,
} from '@bosun/contracts';
import { CfnOutput, Duration, Stack, type StackProps, Tags } from 'aws-cdk-lib';
import * as bedrock from 'aws-cdk-lib/aws-bedrock';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';
import type { z } from 'zod';
import { MODEL_PRICES } from './config.ts';
import {
  APPLICATION_PROFILE_WILDCARD_REASON,
  applicationInferenceProfilesOf,
  bedrockModelStatements,
  MODEL_WILDCARD_REASON,
} from './models.ts';
import {
  approvalRequestQueueArn,
  approvalRequestQueueUrl,
  controlPlaneTaskRoleName,
  EXECUTOR_ALIAS,
  executorFunctionName,
  executorRoleName,
  guardrailName,
  interceptorFunctionName,
  poolLogBucketName,
  runContextKeyAliasArn,
  runEventBusArn,
  stateMachineRoleName,
} from './names.ts';
import {
  acknowledge,
  allowLogging,
  allowTracing,
  bosunFunction,
  type ComponentEnvironment,
  LOG_STREAM_WILDCARD_REASON,
  logGroup,
  NODE24_REASON,
  privateBucket,
  removalPolicy,
  type StageProps,
  TransactionSearch,
  XRAY_WILDCARD_REASON,
} from './shared.ts';

/** Session-tag keys as IAM policy variables: the tenant and environment of the calling session. */
export const SESSION_TENANT = `\${aws:PrincipalTag/${TAG_KEYS.tenant}}`;
export const SESSION_ENVIRONMENT = `\${aws:PrincipalTag/${TAG_KEYS.environment}}`;

/** TTL attribute of ledger entries, counters and step records (`LedgerEntrySchema.expiresAt`). */
export const TTL_ATTRIBUTE = 'expiresAt';

/**
 * The baseline of a pool account (§6.10): what its tenants share. The step executors, the ledger and step
 * store, the data and audit bucket, the key, the role that every access to tenant data goes through, and
 * the three roles the control plane assumes.
 *
 * Nothing here is reachable with a role of its own that can see tenant data. The executors and the
 * interceptors first assume `tenantSession` with the tenant and environment as session tags, and that
 * role's policy compares the tags with partition keys, object prefixes, secret names and resource tags
 * (§5.3, §9.2). The isolation tests in `infra/test` read these statements.
 */
export class PoolStack extends Stack {
  readonly dataKey: kms.Key;
  readonly dataBucket: s3.Bucket;
  readonly tenantSessionRole: iam.Role;
  readonly interceptorLogGroup: logs.LogGroup;
  readonly agentHostLogGroup: logs.LogGroup;
  readonly executorRoles: Readonly<Record<Environment, iam.Role>>;
  /** The guardrail every model call of the pool applies: the executor's screening and the agent hosts' calls. */
  readonly guardrail: { readonly id: string; readonly arn: string; readonly version: string };

  constructor(scope: Construct, id: string, props: StackProps & StageProps) {
    super(scope, id, props);
    const { config, settings } = props;
    const stage = config.stage;
    const prefix = resourcePrefix(stage);
    const cellAccount = config.accounts.cell;
    const arn = (service: string, resource: string) =>
      `arn:aws:${service}:${this.region}:${this.account}:${resource}`;

    // --- Key, bucket, tables ------------------------------------------------------------------------

    this.dataKey = new kms.Key(this, 'DataKey', {
      alias: kmsAliases(stage).poolData,
      description: 'Encrypts the pool account data: bucket, ledger and step tables, guardrail, alarm topic.',
      enableKeyRotation: true,
      removalPolicy: removalPolicy(settings),
      pendingWindow: Duration.days(7),
    });

    const logBucket = privateBucket(
      this,
      'LogBucket',
      {
        bucketName: poolLogBucketName(stage, this.account, this.region),
        lifecycleRules: [{ id: 'ExpireLogs', expiration: Duration.days(settings.logRetentionDays) }],
      },
      settings,
    );

    // One bucket for payloads, bundles and the audit trail (TD-16), keyed by tenant. Object Lock in
    // compliance mode with a default retention: every version written is locked without the writer having
    // to ask, so an audit record cannot be stored unlocked by a mistake in a service. The price is that
    // payloads are locked for the same period, which is one day in dev and demo. Lifecycle rules remove
    // what is older than the lock allows; a locked version is simply skipped until its date has passed.
    const retentionDays = settings.auditRetentionDays;
    this.dataBucket = privateBucket(
      this,
      'DataBucket',
      {
        bucketName: dataBucketName(stage, this.account, this.region),
        versioned: true,
        objectLockEnabled: true,
        objectLockDefaultRetention: s3.ObjectLockRetention.compliance(Duration.days(retentionDays)),
        encryption: s3.BucketEncryption.KMS,
        encryptionKey: this.dataKey,
        bucketKeyEnabled: true,
        serverAccessLogsBucket: logBucket,
        serverAccessLogsPrefix: 'data-bucket/',
        lifecycleRules: [
          {
            id: 'ExpireNoncurrentVersions',
            noncurrentVersionExpiration: Duration.days(retentionDays + 30),
            abortIncompleteMultipartUploadAfter: Duration.days(1),
          },
        ],
      },
      settings,
    );

    const table = (id: string, tableName: string) =>
      new dynamodb.Table(this, id, {
        tableName,
        partitionKey: { name: LEDGER_KEY_ATTRIBUTES.partitionKey, type: dynamodb.AttributeType.STRING },
        sortKey: { name: LEDGER_KEY_ATTRIBUTES.sortKey, type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        timeToLiveAttribute: TTL_ATTRIBUTE,
        encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
        encryptionKey: this.dataKey,
        // Off in dev and demo so that `make destroy` removes the table.
        deletionProtection: settings.retainData,
        removalPolicy: removalPolicy(settings),
      });
    const ledgerTables = Object.fromEntries(
      ENVIRONMENTS.map((environment) => [
        environment,
        table(`Ledger-${environment}`, ledgerTableName(stage, environment)),
      ]),
    ) as Record<Environment, dynamodb.Table>;
    const stepTables = Object.fromEntries(
      ENVIRONMENTS.map((environment) => [
        environment,
        table(`Steps-${environment}`, stepStoreTableName(stage, environment)),
      ]),
    ) as Record<Environment, dynamodb.Table>;

    // --- Log groups (shared, lines carry the tenant; tenants never read a group directly) -----------

    const executorLogGroup = logGroup(this, 'ExecutorLogs', logGroupName(stage, 'executor'), settings);
    this.interceptorLogGroup = logGroup(
      this,
      'InterceptorLogs',
      logGroupName(stage, 'interceptor'),
      settings,
    );
    this.agentHostLogGroup = logGroup(this, 'AgentHostLogs', logGroupName(stage, 'agent-host'), settings);

    // The agent host, gateway and step functions of this account report their spans to Transaction Search.
    new TransactionSearch(this, 'TransactionSearch', {
      logGroup: logGroup(this, 'TransactionSearchLogs', `/bosun/${stage}/infra/transaction-search`, settings),
    });

    // --- Models: the guardrail. The application inference profiles are per tenant environment, in the
    // tenant stacks (§5.3), so that Bedrock's own usage can be attributed to a tenant.

    // A detective layer for inbound documents and user text (§9.3 layer 9). The prompt-attack filter does
    // not evaluate tool results, so nothing structural depends on it.
    const contentFilter = (type: string): bedrock.CfnGuardrail.ContentFilterConfigProperty => ({
      type,
      inputStrength: 'HIGH',
      // A prompt attack is a property of input; AWS requires NONE for its output strength.
      outputStrength: type === 'PROMPT_ATTACK' ? 'NONE' : 'HIGH',
    });
    const guardrail = new bedrock.CfnGuardrail(this, 'Guardrail', {
      name: guardrailName(stage),
      description: 'Screens untrusted inbound text: prompt attacks and harmful content.',
      blockedInputMessaging: 'This input was blocked by the content guardrail.',
      blockedOutputsMessaging: 'This output was blocked by the content guardrail.',
      kmsKeyArn: this.dataKey.keyArn,
      contentPolicyConfig: {
        filtersConfig: ['PROMPT_ATTACK', 'HATE', 'INSULTS', 'SEXUAL', 'VIOLENCE', 'MISCONDUCT'].map(
          contentFilter,
        ),
      },
    });
    const guardrailVersion = new bedrock.CfnGuardrailVersion(this, 'GuardrailVersion', {
      guardrailIdentifier: guardrail.attrGuardrailId,
      description: 'Published by the pool baseline.',
    });
    this.guardrail = {
      id: guardrail.attrGuardrailId,
      arn: guardrail.attrGuardrailArn,
      version: guardrailVersion.attrVersion,
    };

    // --- The tenant-scoped session role -------------------------------------------------------------

    const executorRoleArn = (environment: Environment) =>
      roleArn(this.account, executorRoleName(stage, environment));
    const sessionTagKeys = [TAG_KEYS.tenant, TAG_KEYS.environment];
    const onlySessionTags = { 'ForAllValues:StringEquals': { 'aws:TagKeys': sessionTagKeys } };

    // First trust statement: the executor of `test`. It serves every tenant of the account, so it may name
    // any tenant, which it reads from the tag of the state machine that invoked it, but only its own
    // environment.
    const executorTrust = (environment: Environment) => ({
      ArnEquals: { 'aws:PrincipalArn': executorRoleArn(environment) },
      StringEquals: { [`aws:RequestTag/${TAG_KEYS.environment}`]: environment },
      Null: { [`aws:RequestTag/${TAG_KEYS.tenant}`]: 'false' },
      ...onlySessionTags,
    });
    this.tenantSessionRole = new iam.Role(this, 'TenantSessionRole', {
      roleName: tenantSessionRoleName(stage),
      description: 'Assumed with tenant and environment session tags before any access to tenant data.',
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.SessionTagsPrincipal(
        new iam.AccountPrincipal(this.account).withConditions(executorTrust('test')),
      ),
    });
    const trust = this.tenantSessionRole.assumeRolePolicy;
    if (trust === undefined) throw new Error('The tenant-session role has no trust policy.');
    trust.addStatements(
      new iam.PolicyStatement({
        sid: 'ProdExecutor',
        principals: [new iam.AccountPrincipal(this.account)],
        actions: ['sts:AssumeRole', 'sts:TagSession'],
        conditions: executorTrust('prod'),
      }),
      // A component deployed for one tenant environment (an interceptor) carries that tenant and
      // environment as tags on its own role, and may ask for a session with exactly those values.
      new iam.PolicyStatement({
        sid: 'TenantBoundComponents',
        principals: [new iam.AccountPrincipal(this.account)],
        actions: ['sts:AssumeRole', 'sts:TagSession'],
        conditions: {
          ArnLike: { 'aws:PrincipalArn': roleArn(this.account, `${prefix}-*-interceptor`) },
          StringEquals: {
            [`aws:RequestTag/${TAG_KEYS.tenant}`]: SESSION_TENANT,
            [`aws:RequestTag/${TAG_KEYS.environment}`]: SESSION_ENVIRONMENT,
          },
          ...onlySessionTags,
        },
      }),
    );

    const session = this.tenantSessionRole;
    const tenantEnvironmentKey = `${SESSION_TENANT}#${SESSION_ENVIRONMENT}`;
    // The partition key is `<tenant>#<environment>` in the ledger (`ledgerPartitionKey`); the step store
    // may extend it (`<tenant>#<environment>#<run>`). The "#" after the tenant stops `hanse` from matching
    // a tenant whose id merely starts with "hanse".
    const ownPartitions = {
      'ForAllValues:StringLike': {
        'dynamodb:LeadingKeys': [tenantEnvironmentKey, `${tenantEnvironmentKey}#*`],
      },
    };
    const sessionStatements = [
      new iam.PolicyStatement({
        sid: 'OwnLedgerAndStepPartitions',
        actions: [
          'dynamodb:GetItem',
          'dynamodb:BatchGetItem',
          'dynamodb:Query',
          'dynamodb:PutItem',
          'dynamodb:UpdateItem',
          'dynamodb:DeleteItem',
          'dynamodb:BatchWriteItem',
          'dynamodb:ConditionCheckItem',
        ],
        // The session's environment selects the table, so a `test` session cannot name a `prod` table.
        resources: [
          arn('dynamodb', `table/${prefix}-ledger-${SESSION_ENVIRONMENT}`),
          arn('dynamodb', `table/${prefix}-steps-${SESSION_ENVIRONMENT}`),
        ],
        conditions: ownPartitions,
      }),
      new iam.PolicyStatement({
        sid: 'OwnObjects',
        actions: ['s3:GetObject', 's3:GetObjectVersion', 's3:PutObject'],
        resources: [this.dataBucket.arnForObjects(`${SESSION_TENANT}/${SESSION_ENVIRONMENT}/*`)],
      }),
      new iam.PolicyStatement({
        sid: 'OwnBundles',
        actions: ['s3:GetObject', 's3:GetObjectVersion'],
        resources: [this.dataBucket.arnForObjects(`${SESSION_TENANT}/bundles/*`)],
      }),
      new iam.PolicyStatement({
        sid: 'ListOwnPrefix',
        actions: ['s3:ListBucket'],
        resources: [this.dataBucket.bucketArn],
        conditions: {
          StringLike: {
            's3:prefix': [`${SESSION_TENANT}/${SESSION_ENVIRONMENT}/*`, `${SESSION_TENANT}/bundles/*`],
          },
        },
      }),
      new iam.PolicyStatement({
        sid: 'UseDataKeyThroughStorage',
        actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
        resources: [this.dataKey.keyArn],
        conditions: {
          StringEquals: {
            'kms:ViaService': [`s3.${this.region}.amazonaws.com`, `dynamodb.${this.region}.amazonaws.com`],
          },
        },
      }),
      new iam.PolicyStatement({
        sid: 'OwnLaneClients',
        actions: ['secretsmanager:GetSecretValue'],
        // `laneClientSecretName`: bosun/<stage>/<tenant>/<environment>/lane/<lane>, plus the random suffix.
        resources: [
          arn('secretsmanager', `secret:bosun/${stage}/${SESSION_TENANT}/${SESSION_ENVIRONMENT}/lane/*`),
        ],
      }),
      new iam.PolicyStatement({
        sid: 'OwnTenantParameters',
        actions: ['ssm:GetParameter', 'ssm:GetParameters'],
        // `tenantParameterName`: /bosun/<stage>/tenants/<tenant>/<environment>/<parameter>.
        resources: [
          arn('ssm', `parameter/bosun/${stage}/tenants/${SESSION_TENANT}/${SESSION_ENVIRONMENT}/*`),
        ],
      }),
      new iam.PolicyStatement({
        sid: 'TraceToOwnAgentContext',
        actions: ['context:PutTrace'],
        // Agent Contexts are created at run time with generated ids (D-011), so the ARN cannot be named;
        // the tenant tag the deployer writes on each one is what the grant is tied to.
        resources: [arn('context', '*')],
        conditions: {
          StringEquals: {
            [`aws:ResourceTag/${TAG_KEYS.tenant}`]: SESSION_TENANT,
            [`aws:ResourceTag/${TAG_KEYS.environment}`]: SESSION_ENVIRONMENT,
          },
        },
      }),
    ];
    for (const statement of sessionStatements) session.addToPolicy(statement);
    acknowledge(
      session,
      'AwsSolutions-IAM5',
      'Every wildcard in this policy follows a prefix built from the session tags of the caller (tenant and environment): objects under the tenant prefix, lane secrets and parameters under the tenant path, and Agent Contexts carrying the tenant tag, whose ids are generated at run time. None reaches another tenant; infra/test/isolation.test.ts asserts it.',
    );

    // --- Step executors -----------------------------------------------------------------------------

    const runContextKeyAlias = kmsAliases(stage).runContext;
    const executorRoles: Partial<Record<Environment, iam.Role>> = {};
    for (const environment of ENVIRONMENTS) {
      const role = new iam.Role(this, `ExecutorRole-${environment}`, {
        roleName: executorRoleName(stage, environment),
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
        description: `Step executor of the ${environment} environment. Holds no tenant data permission of its own.`,
      });
      allowLogging(role, executorLogGroup);
      allowTracing(role);
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'AssumeTenantSession',
          actions: ['sts:AssumeRole', 'sts:TagSession'],
          resources: [this.tenantSessionRole.roleArn],
        }),
      );
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'SignRunContexts',
          actions: ['kms:Sign'],
          // The key lives in the cell account and is addressed by its alias; IAM cannot name an alias as
          // a resource, so the statement covers that account's keys and the condition picks the one.
          resources: [`arn:aws:kms:${this.region}:${cellAccount}:key/*`],
          conditions: { 'ForAnyValue:StringEquals': { 'kms:ResourceAliases': runContextKeyAlias } },
        }),
      );
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'EmitRunEvents',
          actions: ['events:PutEvents'],
          resources: [runEventBusArn(stage, cellAccount, this.region)],
        }),
      );
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'OpenApprovalRequests',
          actions: ['sqs:SendMessage'],
          resources: [approvalRequestQueueArn(stage, cellAccount, this.region)],
        }),
      );
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'ReadTenantOfStateMachine',
          // The tenant of a run is the tag the deployer put on the state machine that invoked the function.
          actions: ['states:DescribeStateMachine', 'states:ListTagsForResource'],
          resources: [arn('states', `stateMachine:${prefix}-*`)],
        }),
      );
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'InvokeAgentHosts',
          actions: ['bedrock-agentcore:InvokeAgentRuntime'],
          // `agentRuntimeName`: bosun_<stage>_<tenant>_<environment>_host, followed by a generated suffix.
          resources: [
            arn('bedrock-agentcore', `runtime/bosun_${stage}_*_${environment}_host-*`),
            arn('bedrock-agentcore', `runtime/bosun_${stage}_*_${environment}_host-*/runtime-endpoint/*`),
          ],
        }),
      );
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: 'ScreenUntrustedInput',
          actions: ['bedrock:ApplyGuardrail'],
          resources: [guardrail.attrGuardrailArn],
        }),
      );
      // The executor calls the extraction model of every tenant through that tenant environment's profile.
      for (const statement of bedrockModelStatements(this, config.models, [
        applicationInferenceProfilesOf(this),
      ])) {
        role.addToPolicy(statement);
      }
      acknowledge(
        role,
        'AwsSolutions-IAM5',
        `${LOG_STREAM_WILDCARD_REASON} ${XRAY_WILDCARD_REASON} ${MODEL_WILDCARD_REASON} ${APPLICATION_PROFILE_WILDCARD_REASON} The other wildcards stand for generated or per-tenant name parts under the stage prefix: state machines (bosun-${stage}-<tenant>-…), agent runtimes of this environment and their endpoints, and the cell account's keys narrowed to one alias by a condition.`,
      );

      const environmentVariables: Omit<
        ComponentEnvironment<z.input<typeof ExecutorEnvSchema>>,
        'AWS_REGION'
      > = {
        [EXECUTOR_ENV.BOSUN_STAGE]: stage,
        [EXECUTOR_ENV.LOG_LEVEL]: 'info',
        [EXECUTOR_ENV.BOSUN_ENVIRONMENT]: environment,
        [EXECUTOR_ENV.LEDGER_TABLE]: ledgerTables[environment].tableName,
        [EXECUTOR_ENV.STEP_TABLE]: stepTables[environment].tableName,
        [EXECUTOR_ENV.DATA_BUCKET]: this.dataBucket.bucketName,
        [EXECUTOR_ENV.TENANT_SESSION_ROLE_ARN]: this.tenantSessionRole.roleArn,
        [EXECUTOR_ENV.RUN_CONTEXT_KEY_ARN]: runContextKeyAliasArn(stage, cellAccount, this.region),
        [EXECUTOR_ENV.RUN_CONTEXT_ISSUER]: cellIssuer(stage),
        [EXECUTOR_ENV.RUN_EVENT_BUS_ARN]: runEventBusArn(stage, cellAccount, this.region),
        [EXECUTOR_ENV.APPROVAL_REQUEST_QUEUE_URL]: approvalRequestQueueUrl(stage, cellAccount, this.region),
        [EXECUTOR_ENV.BOSUN_MODEL_PRICES]: JSON.stringify(MODEL_PRICES),
        [EXECUTOR_ENV.GUARDRAIL_ID]: this.guardrail.id,
        [EXECUTOR_ENV.GUARDRAIL_VERSION]: this.guardrail.version,
      };
      const fn = bosunFunction(this, `Executor-${environment}`, {
        functionName: executorFunctionName(stage, environment),
        description: `Step Functions step handler of the ${environment} environment.`,
        entry: 'services/executor/src/handlers/step.ts',
        role,
        logGroup: executorLogGroup,
        environment: environmentVariables,
        // The compiler sizes the longest step and the state time-outs around this value (D-038, D-040), so it
        // is the shared constant: a step then reports its own time-out before Lambda stops the function.
        timeout: Duration.seconds(EXECUTOR_FUNCTION_TIMEOUT_SECONDS),
        memorySize: 1024,
      });
      acknowledge(fn, 'AwsSolutions-L1', NODE24_REASON);
      new lambda.Alias(this, `ExecutorAlias-${environment}`, {
        aliasName: EXECUTOR_ALIAS,
        version: fn.currentVersion,
      });
      executorRoles[environment] = role;

      // The role every state machine of the environment runs as. It can invoke the executor and nothing else.
      const workflowRole = new iam.Role(this, `WorkflowRole-${environment}`, {
        roleName: stateMachineRoleName(stage, environment),
        description: `Execution role of the ${environment} state machines. Invokes the step executor only.`,
        assumedBy: new iam.ServicePrincipal('states.amazonaws.com', {
          conditions: {
            StringEquals: { 'aws:SourceAccount': this.account },
            ArnLike: { 'aws:SourceArn': arn('states', `stateMachine:${prefix}-*`) },
          },
        }),
      });
      workflowRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'InvokeExecutor',
          actions: ['lambda:InvokeFunction'],
          resources: [
            arn('lambda', `function:${executorFunctionName(stage, environment)}:${EXECUTOR_ALIAS}`),
          ],
        }),
      );
      new CfnOutput(this, `WorkflowRoleArn-${environment}`, { value: workflowRole.roleArn });
      new CfnOutput(this, `ExecutorAliasArn-${environment}`, {
        value: arn('lambda', `function:${executorFunctionName(stage, environment)}:${EXECUTOR_ALIAS}`),
      });
    }
    this.executorRoles = executorRoles as Record<Environment, iam.Role>;

    // --- The roles the control plane assumes (§9.2) -------------------------------------------------

    const fromControlPlane = {
      ArnEquals: { 'aws:PrincipalArn': roleArn(cellAccount, controlPlaneTaskRoleName(stage)) },
    };
    const cellRole = (name: 'deployer' | 'starter' | 'reader', description: string, sessionTags: boolean) => {
      // A reader or starter session without its tags could match nothing; refusing it says so at the door.
      const requiredTags: Record<'deployer' | 'starter' | 'reader', readonly string[]> = {
        deployer: [],
        reader: [TAG_KEYS.tenant],
        starter: [TAG_KEYS.tenant, TAG_KEYS.environment],
      };
      const principal = new iam.AccountPrincipal(cellAccount).withConditions(
        requiredTags[name].length === 0
          ? fromControlPlane
          : {
              ...fromControlPlane,
              Null: Object.fromEntries(requiredTags[name].map((key) => [`aws:RequestTag/${key}`, 'false'])),
            },
      );
      return new iam.Role(this, `CellRole-${name}`, {
        roleName: crossAccountRoleName(stage, name),
        description,
        maxSessionDuration: Duration.hours(1),
        assumedBy: sessionTags ? new iam.SessionTagsPrincipal(principal) : principal,
      });
    };

    // The deployer creates and updates state machines for every tenant of the pool account.
    const stateMachines = arn('states', `stateMachine:${prefix}-*`);

    const deployer = cellRole(
      'deployer',
      'Applies release bundles and per-tenant changes: state machines, policies, Agent Contexts.',
      false,
    );
    deployer.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ManageStateMachines',
        actions: [
          'states:CreateStateMachine',
          'states:UpdateStateMachine',
          'states:DeleteStateMachine',
          'states:DescribeStateMachine',
          'states:PublishStateMachineVersion',
          'states:ListStateMachineVersions',
          'states:DeleteStateMachineVersion',
          'states:TagResource',
          'states:UntagResource',
          'states:ListTagsForResource',
        ],
        resources: [stateMachines],
      }),
    );
    deployer.addToPolicy(
      new iam.PolicyStatement({
        sid: 'PassWorkflowRoles',
        actions: ['iam:PassRole'],
        resources: ENVIRONMENTS.map((environment) =>
          roleArn(this.account, stateMachineRoleName(stage, environment)),
        ),
        conditions: { StringEquals: { 'iam:PassedToService': 'states.amazonaws.com' } },
      }),
    );
    deployer.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ManagePoliciesOfStageEngines',
        // Variants and custom policies are created, soaked and replaced at run time (§6.6). The engines
        // themselves, the gateways and the interceptors are changed by CloudFormation only.
        actions: [
          'bedrock-agentcore:CreatePolicy',
          'bedrock-agentcore:UpdatePolicy',
          'bedrock-agentcore:DeletePolicy',
          'bedrock-agentcore:GetPolicy',
          'bedrock-agentcore:ListPolicies',
          'bedrock-agentcore:GetPolicyEngine',
          'bedrock-agentcore:StartPolicyGeneration',
          'bedrock-agentcore:GetPolicyGeneration',
          'bedrock-agentcore:ListPolicyGenerationAssets',
        ],
        resources: [
          arn('bedrock-agentcore', `policy-engine/bosun_${stage}_*`),
          arn('bedrock-agentcore', `policy-engine/bosun_${stage}_*/*`),
        ],
      }),
    );
    deployer.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadStageGateways',
        actions: [
          'bedrock-agentcore:GetGateway',
          'bedrock-agentcore:ListGatewayTargets',
          'bedrock-agentcore:GetGatewayTarget',
        ],
        resources: [
          arn('bedrock-agentcore', `gateway/${prefix}-*`),
          arn('bedrock-agentcore', `gateway/${prefix}-*/*`),
        ],
      }),
    );
    deployer.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ManageAgentContexts',
        // AWS Context has no CloudFormation type, so the deployer creates the tenants' context graphs
        // through the SDK (D-011). Ids are generated, hence the wildcard within this account and Region.
        actions: [
          'context:CreateAgentContext',
          'context:GetAgentContext',
          'context:UpdateAgentContext',
          'context:DeleteAgentContext',
          'context:ListAgentContexts',
          'context:CreateConnection',
          'context:GetConnection',
          'context:UpdateConnection',
          'context:DeleteConnection',
          'context:ListConnections',
          'context:CreateOntology',
          'context:GetOntology',
          'context:DeleteOntology',
          'context:ListOntologies',
          'context:StartOntologyInduction',
          'context:GetOntologyInduction',
          'context:CreateChangeSet',
          'context:GetChangeSet',
          'context:UpdateChangeSet',
          'context:ListChangeSets',
          'context:ListChangeSetOperations',
          'context:ListCurationProposals',
          'context:GetCurationProposal',
          'context:AcceptCurationProposal',
          'context:RejectCurationProposal',
          'context:StartTask',
          'context:GetTask',
          'context:ListTasks',
          'context:TagResource',
          'context:UntagResource',
          'context:ListTagsForResource',
        ],
        resources: [arn('context', '*')],
      }),
    );
    deployer.addToPolicy(
      new iam.PolicyStatement({
        sid: 'StoreBundles',
        actions: ['s3:PutObject', 's3:GetObject'],
        // `bundleObjectKey`: <tenant>/bundles/<hash>.json.
        resources: [this.dataBucket.arnForObjects('*/bundles/*')],
      }),
    );
    deployer.addToPolicy(
      new iam.PolicyStatement({
        sid: 'UseDataKeyThroughS3',
        actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
        resources: [this.dataKey.keyArn],
        conditions: { StringEquals: { 'kms:ViaService': `s3.${this.region}.amazonaws.com` } },
      }),
    );
    deployer.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadTenantParameters',
        // Written by the tenant stacks: where each environment's gateway, policy engine and token endpoint are.
        actions: ['ssm:GetParameter'],
        resources: (['gateway-arn', 'gateway-url', 'policy-engine-arn', 'lane-token-endpoint'] as const).map(
          (name) => arn('ssm', `parameter/bosun/${stage}/tenants/*/${name}`),
        ),
      }),
    );
    deployer.addToPolicy(
      new iam.PolicyStatement({
        sid: 'SetGatewayEnforcementMode',
        // The owner switches a gateway between LOG_ONLY and ENFORCE (§6.6, D-026). `UpdateGateway` replaces the
        // whole configuration, so the gateway's own role is sent back unchanged, which needs `iam:PassRole`.
        actions: ['bedrock-agentcore:UpdateGateway'],
        resources: [arn('bedrock-agentcore', `gateway/${prefix}-*`)],
      }),
    );
    deployer.addToPolicy(
      new iam.PolicyStatement({
        sid: 'PassGatewayRoles',
        actions: ['iam:PassRole'],
        resources: [roleArn(this.account, `${prefix}-*-gateway`)],
        conditions: { StringEquals: { 'iam:PassedToService': 'bedrock-agentcore.amazonaws.com' } },
      }),
    );
    deployer.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WriteTenantParameters',
        // The one parameter CloudFormation cannot write: the ARN of an Agent Context created at run time.
        actions: ['ssm:PutParameter', 'ssm:DeleteParameter', 'ssm:GetParameter', 'ssm:AddTagsToResource'],
        resources: [arn('ssm', `parameter/bosun/${stage}/tenants/*/agent-context-arn`)],
      }),
    );
    acknowledge(
      deployer,
      'AwsSolutions-IAM5',
      `The deployer acts for every tenant of the pool account, so its resources are name patterns under the stage prefix, never "*": state machines bosun-${stage}-*, policy engines bosun_${stage}_* and their policies, gateways bosun-${stage}-* and their roles, bundle objects under <tenant>/bundles/, and the parameters of each tenant environment. AWS Context resources have generated ids and are limited to this account and Region.`,
    );

    const starter = cellRole(
      'starter',
      'Starts and cancels executions and answers approval task tokens.',
      true,
    );
    // A starter session names one tenant environment in its tags, and reaches only that environment's state
    // machines and executions (`stateMachineName`: <prefix>-<tenant>-<environment>-<workflow>). Tenant ids
    // that continue one another after a hyphen are refused at synthesis (`assertUnambiguousTenantIds`).
    const sessionMachines = arn(
      'states',
      `stateMachine:${prefix}-${SESSION_TENANT}-${SESSION_ENVIRONMENT}-*`,
    );
    const sessionExecutions = arn(
      'states',
      `execution:${prefix}-${SESSION_TENANT}-${SESSION_ENVIRONMENT}-*:*`,
    );
    starter.addToPolicy(
      new iam.PolicyStatement({
        sid: 'StartExecutions',
        actions: ['states:StartExecution', 'states:DescribeStateMachine'],
        // The second pattern is a published version: executions start on an explicit version (§4).
        resources: [sessionMachines, `${sessionMachines}:*`],
      }),
    );
    starter.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AnswerTaskTokens',
        // The SendTask actions do not support resource-level permissions: the task token in the request
        // is the capability, and only the approval service of the control plane ever holds one.
        actions: ['states:SendTaskSuccess', 'states:SendTaskFailure', 'states:SendTaskHeartbeat'],
        resources: ['*'],
      }),
    );
    starter.addToPolicy(
      new iam.PolicyStatement({
        sid: 'StopAndRedrive',
        actions: ['states:StopExecution', 'states:DescribeExecution', 'states:RedriveExecution'],
        resources: [sessionExecutions],
      }),
    );
    starter.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WriteTriggerPayload',
        actions: ['s3:PutObject'],
        // `payloadObjectPrefix`, for the tenant and environment the session was tagged with.
        resources: [this.dataBucket.arnForObjects(`${SESSION_TENANT}/${SESSION_ENVIRONMENT}/payloads/*`)],
      }),
    );
    starter.addToPolicy(
      new iam.PolicyStatement({
        sid: 'EncryptThroughS3',
        actions: ['kms:GenerateDataKey'],
        resources: [this.dataKey.keyArn],
        conditions: { StringEquals: { 'kms:ViaService': `s3.${this.region}.amazonaws.com` } },
      }),
    );
    acknowledge(
      starter,
      'AwsSolutions-IAM5',
      `State machines and executions are created at run time (bosun-${stage}-<tenant>-<environment>-<workflow>); every state machine, execution and payload wildcard follows the tenant and environment of the session tags; states:SendTaskSuccess, SendTaskFailure and SendTaskHeartbeat do not support resource-level permissions, so AWS requires Resource "*" for them.`,
    );

    const reader = cellRole(
      'reader',
      'Reads payloads and audit objects of one tenant for an authorised user.',
      true,
    );
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadStepLaneSecret',
        // The connection test of the control plane signs in as the tenant environment's step lane, for the
        // tenant of the session only. Secret ARNs end in a random suffix, hence the trailing wildcard.
        actions: ['secretsmanager:GetSecretValue'],
        resources: [arn('secretsmanager', `secret:bosun/${stage}/${SESSION_TENANT}/*/lane/step-*`)],
      }),
    );
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadTenantObjects',
        actions: ['s3:GetObject', 's3:GetObjectVersion'],
        resources: [this.dataBucket.arnForObjects(`${SESSION_TENANT}/*`)],
      }),
    );
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ListTenantPrefix',
        actions: ['s3:ListBucket'],
        resources: [this.dataBucket.bucketArn],
        conditions: { StringLike: { 's3:prefix': `${SESSION_TENANT}/*` } },
      }),
    );
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadTenantPartitions',
        actions: ['dynamodb:GetItem', 'dynamodb:Query'],
        resources: ENVIRONMENTS.flatMap((environment) => [
          ledgerTables[environment].tableArn,
          stepTables[environment].tableArn,
        ]),
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': `${SESSION_TENANT}#*` } },
      }),
    );
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DecryptThroughStorage',
        actions: ['kms:Decrypt'],
        resources: [this.dataKey.keyArn],
        conditions: {
          StringEquals: {
            'kms:ViaService': [`s3.${this.region}.amazonaws.com`, `dynamodb.${this.region}.amazonaws.com`],
          },
        },
      }),
    );
    reader.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadTenantExecutions',
        actions: ['states:DescribeExecution', 'states:GetExecutionHistory'],
        resources: [arn('states', `execution:${prefix}-${SESSION_TENANT}-*:*`)],
      }),
    );
    acknowledge(
      reader,
      'AwsSolutions-IAM5',
      'Every wildcard follows the tenant of the session tag: objects under the tenant prefix, executions of the tenant state machines, the step lane secret of the tenant environments (whose ARN ends in a random suffix). Table access is limited to the tenant partitions by dynamodb:LeadingKeys.',
    );

    // --- Alarms -------------------------------------------------------------------------------------

    const alarmTopic = new sns.Topic(this, 'Alarms', {
      topicName: `${prefix}-pool-alarms`,
      displayName: `Bosun ${stage} pool alarms`,
      masterKey: this.dataKey,
      enforceSSL: true,
    });
    alarmTopic.addSubscription(new subscriptions.EmailSubscription(config.ownerEmail));
    this.dataKey.grant(
      new iam.ServicePrincipal('cloudwatch.amazonaws.com'),
      'kms:Decrypt',
      'kms:GenerateDataKey*',
    );
    const alarmAction = new cloudwatchActions.SnsAction(alarmTopic);
    const period = Duration.minutes(5);
    const alarm = (id: string, description: string, metric: cloudwatch.IMetric, threshold: number) => {
      const created = new cloudwatch.Alarm(this, id, {
        alarmName: `${prefix}-pool-${id}`,
        alarmDescription: description,
        metric,
        threshold,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      created.addAlarmAction(alarmAction);
    };
    const lambdaMetric = (functionName: string, metricName: 'Errors' | 'Invocations' | 'Throttles') =>
      new cloudwatch.Metric({
        namespace: 'AWS/Lambda',
        metricName,
        dimensionsMap: { FunctionName: functionName },
        statistic: 'Sum',
        period,
      });

    for (const environment of ENVIRONMENTS) {
      alarm(
        `executor-errors-${environment}`,
        `The ${environment} step executor failed an invocation.`,
        lambdaMetric(executorFunctionName(stage, environment), 'Errors'),
        0,
      );
      alarm(
        `ledger-throttles-${environment}`,
        `Requests to the ${environment} ledger are throttled: writes through the gateway are being denied.`,
        ledgerTables[environment].metricThrottledRequestsForOperations({
          operations: [
            dynamodb.Operation.PUT_ITEM,
            dynamodb.Operation.UPDATE_ITEM,
            dynamodb.Operation.GET_ITEM,
            dynamodb.Operation.QUERY,
          ],
          period,
        }),
        0,
      );
    }

    // The interceptor functions belong to the tenant stacks; their names are fixed by the stage config, so
    // the alarms can live here without depending on those stacks. One alarm per tenant environment (an
    // alarm on a math expression takes at most ten metrics), at the 1 % of design §10.3.
    for (const tenant of config.tenants) {
      for (const environment of ENVIRONMENTS) {
        const request = interceptorFunctionName(stage, tenant.id, environment, 'request');
        const response = interceptorFunctionName(stage, tenant.id, environment, 'response');
        alarm(
          `interceptor-error-rate-${tenant.id}-${environment}`,
          `More than 1 % of the gateway interceptor invocations of ${tenant.id}/${environment} fail: its tool calls are being denied.`,
          new cloudwatch.MathExpression({
            expression: 'IF(i1 + i2 > 0, 100 * (e1 + e2) / (i1 + i2), 0)',
            usingMetrics: {
              e1: lambdaMetric(request, 'Errors'),
              e2: lambdaMetric(response, 'Errors'),
              i1: lambdaMetric(request, 'Invocations'),
              i2: lambdaMetric(response, 'Invocations'),
            },
            label: 'Interceptor error rate (%)',
            period,
          }),
          1,
        );
      }
    }

    // A call the interceptor could not record is still let through (D-035), so nothing else would show that
    // replays of tenants' custom rules are running on fewer of their own calls. One metric for the whole pool:
    // the log line names tenant, environment and run for the follow-up.
    const recordingFailures = new logs.MetricFilter(this, 'CallRecordingFailures', {
      logGroup: this.interceptorLogGroup,
      filterPattern: logs.FilterPattern.stringValue('$.metric', '=', CALL_RECORDING_FAILED_METRIC),
      metricNamespace: `Bosun/${stage}`,
      metricName: CALL_RECORDING_FAILED_METRIC,
      metricValue: '1',
    });
    alarm(
      'call-recording-failures',
      "More than ten call or answer records in 15 minutes were not written (one tool call writes up to three): replays of custom rules use fewer of the tenants' own calls.",
      recordingFailures.metric({ statistic: 'Sum', period: Duration.minutes(15) }),
      10,
    );

    // --- Tags and outputs ---------------------------------------------------------------------------

    for (const environment of ENVIRONMENTS) {
      Tags.of(ledgerTables[environment]).add(TAG_KEYS.environment, environment);
      Tags.of(stepTables[environment]).add(TAG_KEYS.environment, environment);
    }

    new CfnOutput(this, 'DataBucketName', { value: this.dataBucket.bucketName });
    new CfnOutput(this, 'LogBucketName', { value: logBucket.bucketName });
    new CfnOutput(this, 'DataKeyArn', { value: this.dataKey.keyArn });
    new CfnOutput(this, 'TenantSessionRoleArn', { value: this.tenantSessionRole.roleArn });
    new CfnOutput(this, 'GuardrailId', { value: guardrail.attrGuardrailId });
    new CfnOutput(this, 'GuardrailPublishedVersion', { value: guardrailVersion.attrVersion });
    for (const name of ['deployer', 'starter', 'reader'] as const) {
      new CfnOutput(this, `CellRoleArn-${name}`, {
        value: roleArn(this.account, crossAccountRoleName(stage, name)),
      });
    }
  }
}
