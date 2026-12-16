import { setTimeout as sleepFor } from 'node:timers/promises';
import { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { KMSClient } from '@aws-sdk/client-kms';
import { S3Client } from '@aws-sdk/client-s3';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SFNClient } from '@aws-sdk/client-sfn';
import { SQSClient } from '@aws-sdk/client-sqs';
import { SSMClient } from '@aws-sdk/client-ssm';
import { STSClient } from '@aws-sdk/client-sts';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { TenantId } from '@bosun/contracts';
import type { Sleep } from '@bosun/core';
import { dynamoLedger, type SessionCredentialsProvider, tenantSessionCredentials } from '@bosun/interceptor';
import { agentCoreRuntime } from './adapters/agent-runtime.ts';
import {
  eventBridgeSink,
  kmsSigner,
  s3Store,
  secretsStore,
  sfnTags,
  sqsQueue,
  tenantParameters,
} from './adapters/aws.ts';
import { bedrockModel } from './adapters/bedrock-model.ts';
import { bundleCache } from './adapters/bundles.ts';
import { cognitoLaneTokens } from './adapters/lane-tokens.ts';
import { mcpGateway } from './adapters/mcp-gateway.ts';
import { dynamoStepStore } from './adapters/step-store.ts';
import type { ExecutorConfig } from './config.ts';
import { createLogger } from './logger.ts';
import type { ExecutorDeps, TenantScope, TenantScopes } from './ports.ts';

/**
 * Wires the executor for Lambda. Two kinds of credentials, kept apart: the function's own role for the
 * cell's shared services (KMS signing, the event bus, the approval queue, Step Functions tags, Bedrock and
 * AgentCore Runtime), and a tenant session per tenant, assumed with session tags, for every read or write
 * of that tenant's data. A tenant's clients are built once and reused while the environment is warm.
 */

const requestHandler = { connectionTimeout: 2000, requestTimeout: 10_000 };

export const sleep: Sleep = async (milliseconds, signal) => {
  try {
    await sleepFor(milliseconds, undefined, signal === undefined ? undefined : { signal });
  } catch {
    // An aborted sleep ends early; the caller checks its own signal.
  }
};

interface TenantClients {
  readonly documents: DynamoDBDocumentClient;
  readonly s3: S3Client;
  readonly secrets: SecretsManagerClient;
  readonly ssm: SSMClient;
}

function tenantScopes(config: ExecutorConfig, sts: STSClient): TenantScopes {
  const region = config.AWS_REGION;
  const clients = new Map<TenantId, TenantClients>();
  const clientsFor = (tenantId: TenantId): TenantClients => {
    const existing = clients.get(tenantId);
    if (existing !== undefined) return existing;
    const credentials: SessionCredentialsProvider = tenantSessionCredentials({
      sts,
      roleArn: config.TENANT_SESSION_ROLE_ARN,
      tenantId,
      environment: config.BOSUN_ENVIRONMENT,
      component: 'executor',
    });
    const created: TenantClients = {
      documents: DynamoDBDocumentClient.from(
        new DynamoDBClient({ region, credentials, maxAttempts: 3, requestHandler }),
      ),
      s3: new S3Client({ region, credentials, maxAttempts: 3, requestHandler }),
      secrets: new SecretsManagerClient({ region, credentials, maxAttempts: 3, requestHandler }),
      ssm: new SSMClient({ region, credentials, maxAttempts: 3, requestHandler }),
    };
    clients.set(tenantId, created);
    return created;
  };
  return {
    scopeFor(tenantId, signal): TenantScope {
      const { documents, s3, secrets, ssm } = clientsFor(tenantId);
      const environment = config.BOSUN_ENVIRONMENT;
      const objects = s3Store({ client: s3, bucket: config.DATA_BUCKET, tenantId, environment, signal });
      return {
        tenantId,
        environment,
        objects,
        steps: dynamoStepStore({
          client: documents,
          tableName: config.STEP_TABLE,
          tenantId,
          environment,
          objects,
          signal,
          now: () => new Date(),
        }),
        ledger: dynamoLedger({
          client: documents,
          tableName: config.LEDGER_TABLE,
          claimTag: 'executor',
          signal,
        }),
        secrets: secretsStore(secrets, signal),
        parameters: tenantParameters({
          client: ssm,
          stage: config.BOSUN_STAGE,
          tenantId,
          environment,
          signal,
        }),
      };
    },
  };
}

export function createExecutorDeps(config: ExecutorConfig): ExecutorDeps {
  const region = config.AWS_REGION;
  const own = { region, maxAttempts: 3, requestHandler };
  return {
    stage: config.BOSUN_STAGE,
    environment: config.BOSUN_ENVIRONMENT,
    issuer: config.RUN_CONTEXT_ISSUER,
    clock: { now: () => new Date() },
    sleep,
    logger: createLogger({
      level: config.LOG_LEVEL,
      service: 'executor',
      bindings: { environment: config.BOSUN_ENVIRONMENT },
    }),
    stateMachines: sfnTags(new SFNClient(own)),
    tenants: tenantScopes(config, new STSClient({ region, maxAttempts: 2, requestHandler })),
    runContextSigner: kmsSigner(new KMSClient(own), config.RUN_CONTEXT_KEY_ARN),
    events: eventBridgeSink(new EventBridgeClient(own), config.RUN_EVENT_BUS_ARN),
    queue: sqsQueue(new SQSClient(own), config.APPROVAL_REQUEST_QUEUE_URL),
    laneTokens: cognitoLaneTokens({ stage: config.BOSUN_STAGE }),
    gateway: mcpGateway(),
    // Model calls are retried by the executor's own fallback rule, not by the SDK behind its back.
    model: bedrockModel(
      new BedrockRuntimeClient({ region, maxAttempts: 1, requestHandler: { connectionTimeout: 2000 } }),
      { id: config.GUARDRAIL_ID, version: config.GUARDRAIL_VERSION },
    ),
    agentRuntime: agentCoreRuntime(
      new BedrockAgentCoreClient({ region, maxAttempts: 1, requestHandler: { connectionTimeout: 2000 } }),
    ),
    prices: config.BOSUN_MODEL_PRICES,
    bundles: bundleCache(),
  };
}
