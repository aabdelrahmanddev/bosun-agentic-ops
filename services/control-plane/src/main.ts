import { randomBytes } from 'node:crypto';
import { setTimeout as sleepFor } from 'node:timers/promises';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { KMSClient } from '@aws-sdk/client-kms';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SQSClient } from '@aws-sdk/client-sqs';
import { cellIssuer } from '@bosun/contracts';
import { createRemoteJWKSet } from 'jose';
import { AgentCoreAdmin } from './adapters/aws/agentcore.ts';
import { BedrockModel, converseWith } from './adapters/aws/bedrock.ts';
import { AwsContextGraph } from './adapters/aws/context.ts';
import { unavailableEvaluations } from './adapters/aws/evaluations.ts';
import { KmsSigner } from './adapters/aws/kms.ts';
import { S3TenantObjects } from './adapters/aws/s3.ts';
import { PoolSessions } from './adapters/aws/sessions.ts';
import { StepFunctionsAdmin, StepFunctionsExecutions } from './adapters/aws/sfn.ts';
import { SqsConsumer } from './adapters/aws/sqs.ts';
import { SecretsManagerWebhookSecrets } from './adapters/aws/webhook-secrets.ts';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { openRegistry } from './db/connect.ts';
import type { Deps } from './deps.ts';
import { joseVerifier } from './http/auth.ts';
import { consumeQueue, every } from './workers/loops.ts';
import { requestQueueHandler } from './workers/request-queue.ts';

/**
 * The service's entry point (`dist/server.mjs`). The server listens first, so the container's `/health` (liveness)
 * passes while migrations run. Migrations are retried every 10 s; once they succeed the workers start, and only
 * then does `/readyz` turn ready, for the life of the process. The load balancer's target group checks `/readyz`,
 * so while a ready task exists, a task whose migrations never succeed takes no traffic: the deployment circuit
 * breaker rolls the deploy back, CloudFormation fails and `make deploy` exits non-zero, instead of new code serving
 * against the old schema with no queue consumers. A load balancer whose targets are all unhealthy sends requests to
 * all of them, so when no task is ready, as on a first deployment, such a task does receive whatever reaches the
 * load balancer once it has failed its health checks (D-039). SIGTERM (ECS stopping the task) closes the server,
 * stops the workers after their current message, and closes the pool.
 */

const config = loadConfig(process.env);
const { env } = config;
const logger = {
  level: env.LOG_LEVEL,
  base: { service: 'control-plane', stage: env.BOSUN_STAGE },
  // Never a body, a token or a header: request lines carry method, URL, status and ids only.
  redact: {
    paths: ['req.headers', 'res.headers', '*.authorization', '*.password', '*.secret', '*.taskToken'],
    remove: true,
  },
};

const clock = { now: () => new Date() };
const target = { region: env.AWS_REGION, stage: env.BOSUN_STAGE, poolAccountId: env.POOL_ACCOUNT_ID };
const sessions = new PoolSessions(target);
const agentCore = new AgentCoreAdmin(target, sessions);
const kms = new KMSClient({ region: env.AWS_REGION });

const db = await openRegistry({
  region: env.AWS_REGION,
  secretArn: env.DB_SECRET_ARN,
  database: env.DB_NAME,
  assets: config.assets,
});

const deps: Deps = {
  db,
  ports: {
    model: new BedrockModel({
      converse: converseWith(new BedrockRuntimeClient({ region: env.AWS_REGION, maxAttempts: 1 })),
      models: config.models,
      clock,
      sleep: (ms, signal) => sleepFor(ms, undefined, signal === undefined ? {} : { signal }),
      random: Math.random,
      onUsage: (usage) => app.log.info({ usage }, 'model call'),
    }),
    gateway: agentCore,
    policyAdmin: agentCore,
    stateMachines: new StepFunctionsAdmin(target, sessions),
    executions: new StepFunctionsExecutions(target, sessions),
    objects: new S3TenantObjects(target, sessions),
    context: new AwsContextGraph(target, sessions),
    evaluations: unavailableEvaluations,
    // The cell account, with the service's own role: webhook secrets live where the service runs (D-028).
    webhookSecrets: new SecretsManagerWebhookSecrets(
      env.BOSUN_STAGE,
      new SecretsManagerClient({ region: env.AWS_REGION }),
      clock,
    ),
    approvalSigner: new KmsSigner(kms, env.APPROVAL_KEY_ARN),
    manifestSigner: new KmsSigner(kms, env.MANIFEST_KEY_ARN),
  },
  verifier: joseVerifier({
    issuer: env.OIDC_ISSUER,
    clientId: env.OIDC_AUDIENCE,
    keys: createRemoteJWKSet(new URL(`${env.OIDC_ISSUER}/.well-known/jwks.json`), {
      timeoutDuration: 5_000,
      cooldownDuration: 30_000,
    }),
  }),
  clock,
  random: { bytes: (length) => new Uint8Array(randomBytes(length)) },
  settings: {
    stage: env.BOSUN_STAGE,
    region: env.AWS_REGION,
    poolAccountId: env.POOL_ACCOUNT_ID,
    issuer: cellIssuer(env.BOSUN_STAGE),
    models: config.models,
    assets: config.assets,
  },
};

const { app, services, readiness } = await buildApp(deps, { logger });
const log = app.log;
await app.listen({ host: '0.0.0.0', port: env.PORT });

const workers = new AbortController();

// Two tasks may start together; the advisory lock in `migrate` lets one apply and the other wait. A registry that
// is not reachable yet (a paused cluster resuming) is retried: `/health` stays up and `/readyz` stays not ready.
while (!workers.signal.aborted) {
  try {
    const applied = await db.migrate();
    log.info({ applied }, 'registry migrated');
    break;
  } catch (error) {
    log.error({ err: error }, 'migrating the registry failed; retrying');
    await sleepFor(10_000);
  }
}

const sqs = new SQSClient({ region: env.AWS_REGION });
const loops = [
  consumeQueue(
    'run-events',
    new SqsConsumer(sqs, env.RUN_EVENT_QUEUE_URL),
    (message) => services.projector.handle(message),
    log,
    workers.signal,
  ),
  consumeQueue(
    'approval-requests',
    new SqsConsumer(sqs, env.APPROVAL_REQUEST_QUEUE_URL),
    // Approval requests and operator requests share the queue; `kind` tells them apart.
    requestQueueHandler({ approvals: services.approvals, operators: services.operators }),
    log,
    workers.signal,
  ),
  every('outbox', 5_000, (signal) => services.relay.drain(signal), log, workers.signal),
  every('approval-expiry', 30_000, (signal) => services.approvals.sweep(signal), log, workers.signal),
];
// Migrated and consuming: from now on `/readyz` tells the load balancer this task may take traffic.
if (!workers.signal.aborted) {
  readiness.markReady();
  log.info('ready');
}

let stopping = false;
async function shutdown(reason: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info({ reason }, 'shutting down');
  // The load balancer deregisters the task first; new requests stop, open ones finish.
  await app.close();
  workers.abort();
  await Promise.allSettled(loops);
  await db.close();
  log.info('stopped');
}

process.once('SIGTERM', () => void shutdown('SIGTERM').finally(() => process.exit(0)));
process.once('SIGINT', () => void shutdown('SIGINT').finally(() => process.exit(0)));
process.on('unhandledRejection', (error) => {
  log.fatal({ err: error }, 'unhandled rejection');
  void shutdown('unhandledRejection').finally(() => process.exit(1));
});
