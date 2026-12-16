import { setTimeout as sleep } from 'node:timers/promises';
import { S3Client } from '@aws-sdk/client-s3';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SSMClient } from '@aws-sdk/client-ssm';
import { tenantParameterName } from '@bosun/contracts';
import { MAX_OUTPUT_TOKENS_PER_CALL } from '@bosun/core';
import { configureLogging, type Model } from '@strands-agents/sdk';
import { createParameterReader, createSecretStringReader } from './adapters/aws-reads.ts';
import { createAwsContextGraph } from './adapters/context-mcp.ts';
import { createS3BundleSource } from './adapters/s3-bundles.ts';
import { createBundleStore } from './bundle-store.ts';
import { loadHostConfig } from './config.ts';
import { createAgentContextArnSource } from './context-arn.ts';
import type { HostDeps } from './handler.ts';
import { createLaneTokenProvider } from './lane-token.ts';
import { createLogger, errorName } from './logger.ts';
import { createBedrockModel, DEFAULT_MODEL_RETRY } from './model.ts';
import { createPublicKeyVerifier } from './run-context.ts';
import { createHostServer } from './server.ts';

/** Entry point of the container: wires the AWS adapters and serves the AgentCore Runtime contract. */

/** AgentCore Runtime caps an agent step at the step's time-out (300 s); this is a backstop above it. */
const MAX_INVOCATION_MS = 15 * 60_000;
/** Output tokens per model call. The step's token limit bounds the whole session on top of this. */
/** AgentCore stops a container some seconds after SIGTERM; running steps get most of that time. */
const SHUTDOWN_GRACE_MS = 20_000;

function main(): void {
  const config = loadHostConfig(process.env);
  const logger = createLogger(config.LOG_LEVEL).child({
    service: 'agent-host',
    tenantId: config.BOSUN_TENANT_ID,
    environment: config.BOSUN_ENVIRONMENT,
  });
  // The SDK's own warnings and errors go through the platform logger. Its debug and info lines are dropped:
  // they are written for local development and some name message content.
  configureLogging({
    debug: () => undefined,
    info: () => undefined,
    warn: (...args) => logger.warn('strands', { detail: sdkLine(args) }),
    error: (...args) => logger.error('strands', { detail: sdkLine(args) }),
  });

  const clock = { now: () => new Date() };
  const now = () => Date.now();
  const region = config.AWS_REGION;
  const models = new Map<string, Model>();

  const deps: HostDeps = {
    config,
    logger,
    clock,
    sleep: (ms, signal) => sleep(ms, undefined, signal === undefined ? {} : { signal }),
    verifier: createPublicKeyVerifier(config.RUN_CONTEXT_PUBLIC_KEY),
    bundles: createBundleStore(createS3BundleSource(new S3Client({ region }), config.DATA_BUCKET)),
    laneTokens: createLaneTokenProvider({
      tokenEndpoint: config.LANE_TOKEN_ENDPOINT,
      readSecret: createSecretStringReader(
        new SecretsManagerClient({ region }),
        config.LANE_CLIENT_SECRET_NAME,
      ),
      fetch,
      clock,
      sleep: (ms, signal) => sleep(ms, undefined, signal === undefined ? {} : { signal }),
      random: Math.random,
    }),
    createModel: (target) => {
      // One model (and its Bedrock client) per profile for the life of the container, so connections are
      // reused. A model holds no conversation state: each invocation's agent keeps its own.
      const known = models.get(target.profileArn);
      if (known !== undefined) return known;
      const model = createBedrockModel(target, {
        region,
        maxTokens: MAX_OUTPUT_TOKENS_PER_CALL,
        guardrail:
          config.GUARDRAIL_ID === undefined || config.GUARDRAIL_VERSION === undefined
            ? undefined
            : { id: config.GUARDRAIL_ID, version: config.GUARDRAIL_VERSION },
      });
      models.set(target.profileArn, model);
      return model;
    },
    contextGraph:
      config.AGENT_CONTEXT_MCP_URL === undefined
        ? undefined
        : createAwsContextGraph({
            stage: config.BOSUN_STAGE,
            tenantId: config.BOSUN_TENANT_ID,
            urlTemplate: config.AGENT_CONTEXT_MCP_URL,
            region,
            now,
          }),
    agentContextArn: createAgentContextArnSource({
      fromEnv: config.AGENT_CONTEXT_ARN,
      readParameter: createParameterReader(
        new SSMClient({ region }),
        tenantParameterName(
          config.BOSUN_STAGE,
          config.BOSUN_TENANT_ID,
          config.BOSUN_ENVIRONMENT,
          'agent-context-arn',
        ),
      ),
      now,
    }),
    modelRetry: DEFAULT_MODEL_RETRY,
    maxInvocationMs: MAX_INVOCATION_MS,
  };

  const host = createHostServer(deps);
  host.server.listen(config.PORT, '0.0.0.0', () => {
    logger.info('agent host listening', {
      port: config.PORT,
      liveContextEndpoint: config.AGENT_CONTEXT_MCP_URL !== undefined,
      guardrail: config.GUARDRAIL_ID !== undefined,
    });
  });

  let stopping = false;
  const stop = (signalName: string): void => {
    if (stopping) return;
    stopping = true;
    logger.info('shutting down', { signal: signalName });
    host.shutdown(SHUTDOWN_GRACE_MS).then(
      () => process.exit(0),
      (error: unknown) => {
        logger.error('shutdown failed', { error: errorName(error) });
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('unhandledRejection', (error) =>
    logger.error('unhandled rejection', { error: errorName(error) }),
  );
}

/**
 * The SDK formats its lines as `key=<value> | message`. The values can quote a tool's or a provider's error
 * text, so only the fixed message after the last separator is kept.
 */
function sdkLine(args: readonly unknown[]): string {
  const first = args[0];
  if (typeof first !== 'string') return errorName(first);
  const separator = first.lastIndexOf(' | ');
  return separator === -1 ? '(unformatted SDK line)' : first.slice(separator + 3, separator + 203);
}

main();
