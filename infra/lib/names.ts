import {
  approvalRequestQueueName,
  type Environment,
  kmsAliases,
  resourcePrefix,
  runEventBusName,
  type StageName,
  type TenantId,
} from '@bosun/contracts';

/**
 * Names that only `infra/` and the deploy scripts need. Every name a service must find is in
 * `@bosun/contracts` (`deployment.ts`) and is taken from there; the names here follow the same prefix.
 *
 * Roles are named, not generated, because resource policies in another account (key, queue, bus, role
 * trust) have to name them before they exist.
 */

export function stackId(stage: StageName, name: string): string {
  return `Bosun-${stage}-${name}`;
}

/** The id of each stack of a stage, in deployment order. `scripts/deploy.ts` and `destroy.ts` use it. */
export function stackOrder(stage: StageName, tenantIds: readonly string[]): string[] {
  return [
    stackId(stage, 'Guardrails'),
    stackId(stage, 'Build'),
    stackId(stage, 'Cell'),
    stackId(stage, 'Web'),
    stackId(stage, 'Pool'),
    stackId(stage, 'Sandbox'),
    ...tenantIds.map((tenantId) => stackId(stage, `Tenant-${tenantId}`)),
  ];
}

// Cell account.

/** Task role of the control plane. The pool account's `deployer`, `starter` and `reader` roles trust it. */
export function controlPlaneTaskRoleName(stage: StageName): string {
  return `${resourcePrefix(stage)}-control-plane-task`;
}

export function ecrRepositoryName(stage: StageName, image: 'control-plane' | 'agent-host'): string {
  return `${resourcePrefix(stage)}/${image}`;
}

export function buildProjectName(stage: StageName): string {
  return `${resourcePrefix(stage)}-images`;
}

/**
 * Where `scripts/deploy.ts` uploads the source archive. The bucket is versioned and a build is started with
 * the version id of its archive, so that two archives can never be confused.
 */
export const BUILD_SOURCE_PREFIX = 'source/';
export const DEFAULT_SOURCE_KEY = `${BUILD_SOURCE_PREFIX}source.zip`;

/** Dockerfile of each image, from the repository root. The owners of those folders provide them. */
export const DOCKERFILES = {
  'control-plane': 'services/control-plane/Dockerfile',
  'agent-host': 'agents/host/Dockerfile',
} as const;

/** Source archives for CodeBuild. Bucket names are global, hence the account and Region. */
export function buildSourceBucketName(stage: StageName, accountId: string, region: string): string {
  return `${resourcePrefix(stage)}-build-source-${accountId}-${region}`;
}

export function webBucketName(stage: StageName, accountId: string, region: string): string {
  return `${resourcePrefix(stage)}-web-${accountId}-${region}`;
}

/** Alias of the symmetric key that encrypts the cell's own data (registry, alarm topic). */
export function cellDataKeyAlias(stage: StageName): string {
  return `alias/${resourcePrefix(stage)}-cell-data`;
}

/** Prefix of a Cognito hosted domain. Unique per Region across AWS, hence the account id. */
export function cognitoDomainPrefix(stage: StageName, purpose: string, accountId: string): string {
  return `${resourcePrefix(stage)}-${purpose}-${accountId}`;
}

export const REGISTRY_DATABASE_NAME = 'bosun';
export const CONTROL_PLANE_PORT = 8080;
/** Liveness path the container health check calls: the process is up. It must not need a token. */
export const CONTROL_PLANE_HEALTH_PATH = '/health';
/**
 * Readiness path the load balancer's target group checks: 503 until the task has migrated the registry and started
 * its workers, then 200 for the life of the task. It must not need a token.
 */
export const CONTROL_PLANE_READY_PATH = '/readyz';
/** Callback paths of the web app's sign-in (authorization code with PKCE). */
export const WEB_SIGN_IN_CALLBACK_PATH = '/auth/callback';
export const WEB_SIGN_OUT_PATH = '/';

// ARNs of cell resources, built from names so that a stack in another account can refer to them without a
// CloudFormation export, which cannot cross an account boundary.

export function runEventBusArn(stage: StageName, cellAccount: string, region: string): string {
  return `arn:aws:events:${region}:${cellAccount}:event-bus/${runEventBusName(stage)}`;
}

export function approvalRequestQueueUrl(stage: StageName, cellAccount: string, region: string): string {
  return `https://sqs.${region}.amazonaws.com/${cellAccount}/${approvalRequestQueueName(stage)}`;
}

export function approvalRequestQueueArn(stage: StageName, cellAccount: string, region: string): string {
  return `arn:aws:sqs:${region}:${cellAccount}:${approvalRequestQueueName(stage)}`;
}

/** ARN of the alias of the run-context signing key. KMS accepts an alias ARN as the key id of `Sign`. */
export function runContextKeyAliasArn(stage: StageName, cellAccount: string, region: string): string {
  return `arn:aws:kms:${region}:${cellAccount}:${kmsAliases(stage).runContext}`;
}

// Pool account.

/** Execution role of the step executor of one environment. Signs run contexts, so the cell's key names it. */
export function executorRoleName(stage: StageName, environment: Environment): string {
  return `${resourcePrefix(stage)}-executor-${environment}`;
}

export function executorFunctionName(stage: StageName, environment: Environment): string {
  return `${resourcePrefix(stage)}-executor-${environment}`;
}

/** The alias state machines invoke, so that a deploy does not change the ARN in running definitions (§6.3). */
export const EXECUTOR_ALIAS = 'live';

/** The role the deployer passes to every state machine of one environment. */
export function stateMachineRoleName(stage: StageName, environment: Environment): string {
  return `${resourcePrefix(stage)}-workflow-${environment}`;
}

export function interceptorRoleName(stage: StageName, tenantId: TenantId, environment: Environment): string {
  return `${resourcePrefix(stage)}-${tenantId}-${environment}-interceptor`;
}

export function interceptorFunctionName(
  stage: StageName,
  tenantId: TenantId,
  environment: Environment,
  point: 'request' | 'response',
): string {
  return `${resourcePrefix(stage)}-${tenantId}-${environment}-interceptor-${point}`;
}

export function agentHostRoleName(stage: StageName, tenantId: TenantId, environment: Environment): string {
  return `${resourcePrefix(stage)}-${tenantId}-${environment}-agent-host`;
}

export function gatewayRoleName(stage: StageName, tenantId: TenantId, environment: Environment): string {
  return `${resourcePrefix(stage)}-${tenantId}-${environment}-gateway`;
}

/** The endpoint of an agent runtime that the executor invokes. It pins a runtime version (§6.3). */
export const AGENT_RUNTIME_ENDPOINT = 'live';

/** Server access logs of the pool account's buckets. */
export function poolLogBucketName(stage: StageName, accountId: string, region: string): string {
  return `${resourcePrefix(stage)}-pool-logs-${accountId}-${region}`;
}

export function guardrailName(stage: StageName): string {
  return `${resourcePrefix(stage)}-untrusted-input`;
}

/**
 * Where the owner stores a tenant's Slack bot token (`{ "token": "xoxb-…" }`) once the Slack app is
 * installed. The tenant's `slack` gateway target is created when the secret exists.
 */
export function slackTokenSecretName(stage: StageName, tenantId: TenantId): string {
  return `bosun/${stage}/${tenantId}/connections/slack`;
}

// Sandbox account.

/** Secret with the id and secret of the sandbox TMS client of one dataset, or of the admin client. */
export function sandboxClientSecretName(stage: StageName, client: string): string {
  return `bosun/${stage}/sandbox/tms/${client}`;
}

export const SANDBOX_DATABASE_NAME = 'tms';
export const SANDBOX_RESOURCE_SERVER_ID = 'tms';
