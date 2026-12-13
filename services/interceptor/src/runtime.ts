import { setTimeout as sleepFor } from 'node:timers/promises';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { STSClient } from '@aws-sdk/client-sts';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { type InterceptorEnv, InterceptorEnvSchema } from '@bosun/contracts';
import type { Sleep } from '@bosun/core';
import { dynamoLedger } from './adapters/dynamo-ledger.ts';
import { publicKeyVerifier } from './adapters/public-key-verifier.ts';
import { s3Objects } from './adapters/s3-objects.ts';
import { tenantSessionCredentials } from './adapters/tenant-session.ts';
import { createLogger } from './logger.ts';
import type { InterceptorDeps } from './ports.ts';

/**
 * The production wiring of the interceptors: the environment the deployer set, and AWS clients that act
 * only through the tenant session of that environment's tenant. Built once per execution environment, on
 * the first invocation, and reused while Lambda keeps it warm.
 */

/** The function's time-out is 10 s; the interceptor answers within this, so the gateway never times out on it. */
export const INTERCEPTOR_DEADLINE_MS = 7000;

const sleep: Sleep = async (milliseconds, signal) => {
  try {
    await sleepFor(milliseconds, undefined, signal === undefined ? undefined : { signal });
  } catch {
    // Aborted: the port accepts an early return.
  }
};

/** AWS SDK settings for a call on the gateway's hot path: short, and retried at most once by the SDK. */
const requestHandler = { connectionTimeout: 1000, requestTimeout: 2500 };

export function loadInterceptorEnv(source: NodeJS.ProcessEnv = process.env): InterceptorEnv {
  return InterceptorEnvSchema.parse(source);
}

export function createInterceptorDeps(
  env: InterceptorEnv,
  component: 'request' | 'response',
): InterceptorDeps {
  const region = env.AWS_REGION;
  const credentials = tenantSessionCredentials({
    sts: new STSClient({ region, maxAttempts: 2, requestHandler }),
    roleArn: env.TENANT_SESSION_ROLE_ARN,
    tenantId: env.BOSUN_TENANT_ID,
    environment: env.BOSUN_ENVIRONMENT,
    component: `interceptor-${component}`,
  });
  const documents = DynamoDBDocumentClient.from(
    new DynamoDBClient({ region, credentials, maxAttempts: 2, requestHandler }),
  );
  const s3 = new S3Client({ region, credentials, maxAttempts: 2, requestHandler });
  const logger = createLogger({
    level: env.LOG_LEVEL,
    service: `interceptor-${component}`,
    bindings: { tenantId: env.BOSUN_TENANT_ID, environment: env.BOSUN_ENVIRONMENT },
  });
  return {
    env,
    clock: { now: () => new Date() },
    runContextVerifier: publicKeyVerifier(env.RUN_CONTEXT_PUBLIC_KEY),
    approvalVerifier: publicKeyVerifier(env.APPROVAL_PUBLIC_KEY),
    ledger: ({ claimTag, signal }) =>
      dynamoLedger({ client: documents, tableName: env.LEDGER_TABLE, claimTag, signal }),
    objects: (signal) =>
      s3Objects({
        client: s3,
        bucket: env.DATA_BUCKET,
        tenantId: env.BOSUN_TENANT_ID,
        environment: env.BOSUN_ENVIRONMENT,
        signal,
      }),
    logger,
    sleep,
    deadlineMs: INTERCEPTOR_DEADLINE_MS,
  };
}
