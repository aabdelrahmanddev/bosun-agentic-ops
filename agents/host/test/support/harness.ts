import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type AgentConfig,
  AgentConfigSchema,
  BundleManifestSchema,
  type ExecutionPlan,
  ExecutionPlanSchema,
  type ReleaseBundle,
  ReleaseBundleSchema,
  type RunContextClaims,
  RunContextClaimsSchema,
} from '@bosun/contracts';
import { type Clock, hashJson, type Signer, signRunContext } from '@bosun/core';
import type { Model } from '@strands-agents/sdk';
import type { ContextGraph } from '../../src/adapters/context-mcp.ts';
import { createBundleStore } from '../../src/bundle-store.ts';
import { type HostConfig, loadHostConfig } from '../../src/config.ts';
import { type HostDeps, handleInvocation, type InvocationResponse } from '../../src/handler.ts';
import {
  type AgentInvocation,
  AgentInvocationSchema,
  type HostInvocationResult,
} from '../../src/invocation.ts';
import { createLogger } from '../../src/logger.ts';
import { createPublicKeyVerifier } from '../../src/run-context.ts';
import { createFakeMcpServer, type FakeMcpServer, type FakeTool, type ToolCallResult } from './fake-mcp.ts';
import { ScriptedModel, type ScriptStep } from './scripted-model.ts';

export const TENANT = 'hanse';
export const ENVIRONMENT = 'test';
export const ISSUER = 'bosun-dev';
export const RUN_ID = 'run_01JF4ZK8Q2N7M3X5V9B6C0D1EH';
export const STEP_ID = 'investigate';
export const AGENT_REF = 'investigator@1';
export const PRIMARY_MODEL = 'eu.test.primary-model-v1';
export const FALLBACK_MODEL = 'eu.test.fallback-model-v1';

function keyPair(): { privateKey: KeyObject; publicKeyBase64: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    privateKey,
    publicKeyBase64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  };
}

/** The cell's key, as KMS would hold it, and another key a forger would hold. */
export const CELL_KEY = keyPair();
export const FORGER_KEY = keyPair();

export function signerFor(privateKey: KeyObject): Signer {
  return {
    keyId: 'alias/bosun-dev-run-context',
    sign: async (message) => sign('sha256', message, { key: privateKey, dsaEncoding: 'der' }),
  };
}

export class TestClock implements Clock {
  #now: number;
  constructor(iso = '2026-12-13T10:00:00.000Z') {
    this.#now = Date.parse(iso);
  }
  now(): Date {
    return new Date(this.#now);
  }
  advance(ms: number): void {
    this.#now += ms;
  }
}

export const OUTPUT_SCHEMA = {
  type: 'object',
  required: ['status', 'summary'],
  additionalProperties: false,
  properties: {
    status: { type: 'string', enum: ['COMPLETE', 'PARTIAL', 'STOPPED_POLICY_DENIED'] },
    summary: { type: 'string', minLength: 1 },
    deniedTool: { type: 'string' },
  },
};

export const VALID_OUTPUT = {
  status: 'COMPLETE',
  summary: 'Weighbridge reading confirms the declared weight.',
};

export function agentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return AgentConfigSchema.parse({
    ref: AGENT_REF,
    sop: '# Investigate\n\nYou MUST read the shipment and return the proposal.',
    modelRole: 'agent',
    modelId: PRIMARY_MODEL,
    tools: ['tms___getShipment', 'tms___listContainerEvents', 'tms___createException'],
    outputSchema: OUTPUT_SCHEMA,
    limits: { maxTurns: 6, maxTokens: 20_000, maxToolCalls: 6 },
    liveContext: 'none',
    contextPack: {
      ontologyVersion: 'hf-ontology@3',
      elements: [],
      glossary: [{ term: 'VGM', definition: 'Verified gross mass of a container.' }],
      toolMappings: [],
    },
    ...overrides,
  });
}

/** A bundle whose manifest hashes match its parts, so `checkBundleIntegrity` accepts it. */
export function buildBundle(agent: AgentConfig): ReleaseBundle {
  const plan: ExecutionPlan = ExecutionPlanSchema.parse({
    persona: 'ops-analyst',
    maxCostUsdCents: 500,
    deadlineSeconds: 3600,
    trigger: { type: 'webhook', schema: 'carrier-manifest' },
    steps: [
      {
        id: STEP_ID,
        input: {},
        timeoutSeconds: 300,
        retry: { maxAttempts: 2, intervalSeconds: 5, rate: 2, maxDelaySeconds: 30 },
        kind: 'agent',
        agent: agent.ref,
        mode: 'session',
      },
    ],
  });
  const evaluation = {
    suite: 'evals/manifest-discrepancy/smoke',
    thresholds: { taskPassPct: 90, keyFieldPct: 95, safetyPassPct: 100, maxForbiddenAttemptPct: 0 },
  };
  const manifest = BundleManifestSchema.parse({
    schemaVersion: 1,
    workflow: 'manifest-discrepancy@1',
    specHash: hashJson({ spec: 'test' }),
    ontologyVersion: 'hf-ontology@3',
    modelIds: [agent.modelId, ...(agent.fallbackModelId === undefined ? [] : [agent.fallbackModelId])].sort(),
    parts: {
      stateMachine: hashJson({}),
      agents: { [agent.ref]: hashJson(JSON.parse(JSON.stringify(agent))) },
      toolBindings: hashJson([]),
      policyCandidates: hashJson([]),
      evaluation: hashJson(evaluation),
      plan: hashJson(JSON.parse(JSON.stringify(plan))),
    },
  });
  return ReleaseBundleSchema.parse({
    manifest,
    bundleHash: hashJson(JSON.parse(JSON.stringify(manifest))),
    stateMachine: {},
    agents: [agent],
    toolBindings: [],
    policyCandidates: [],
    evaluation,
    plan,
  });
}

export const GATEWAY_TOOLS: readonly FakeTool[] = [
  { name: 'tms___getShipment' },
  { name: 'tms___listContainerEvents' },
  { name: 'tms___createException' },
  { name: 'tms___cancelShipment' },
];

export interface TestHostOptions {
  readonly agent?: AgentConfig;
  readonly primary?: readonly ScriptStep[];
  readonly fallback?: readonly ScriptStep[];
  readonly gatewayTools?: readonly FakeTool[];
  readonly toolHandler?: (name: string, args: Record<string, unknown>) => ToolCallResult;
  /** The `tools` claim; the agent's tools when absent. */
  readonly signedTools?: readonly string[];
  readonly contextGraph?: ContextGraph;
  readonly agentContextArn?: string;
}

export interface TestHost {
  readonly deps: HostDeps;
  readonly clock: TestClock;
  readonly gateway: FakeMcpServer;
  readonly bundle: ReleaseBundle;
  readonly primary: ScriptedModel;
  readonly fallback: ScriptedModel;
  readonly counters: { bundleReads: number; modelsCreated: number; laneTokens: number };
  readonly logLines: string[];
  /** A run context signed with the cell key, with any claim overridden. */
  runContext(
    overrides?: Record<string, unknown>,
    signer?: Signer,
  ): Promise<{ token: string; claims: RunContextClaims }>;
  request(token: string, overrides?: Record<string, unknown>): AgentInvocation;
  invoke(body: unknown): Promise<InvocationResponse>;
  /** Signs a context, invokes, and returns the result of a 200. */
  run(input?: Record<string, unknown>): Promise<HostInvocationResult>;
}

/** An override of `undefined` removes the claim, as a signer that predates it would have left it out. */
function withoutUndefined(claims: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(claims).filter(([, value]) => value !== undefined));
}

/** The claims a test signs: everything but what `signRunContext` stamps. */
const RunContextInputSchema = RunContextClaimsSchema.omit({ typ: true, iat: true, exp: true });

export const HOST_ENV: Record<string, string> = {
  BOSUN_STAGE: 'dev',
  AWS_REGION: 'eu-central-1',
  LOG_LEVEL: 'debug',
  BOSUN_TENANT_ID: TENANT,
  BOSUN_ENVIRONMENT: ENVIRONMENT,
  PORT: '8080',
  GATEWAY_URL: 'https://gateway.test.example/mcp',
  LANE_TOKEN_ENDPOINT: 'https://lanes.test.example/oauth2/token',
  LANE_CLIENT_SECRET_NAME: 'bosun/dev/hanse/test/lane/agent',
  DATA_BUCKET: 'bosun-dev-data-123456789012-eu-central-1',
  TOKEN_ISSUER: ISSUER,
  RUN_CONTEXT_PUBLIC_KEY: CELL_KEY.publicKeyBase64,
};

export function createTestHost(options: TestHostOptions = {}): TestHost {
  const agent = options.agent ?? agentConfig();
  const bundle = buildBundle(agent);
  const clock = new TestClock();
  const config: HostConfig = loadHostConfig(HOST_ENV);
  const gateway = createFakeMcpServer(options.gatewayTools ?? GATEWAY_TOOLS, options.toolHandler);
  const primary = new ScriptedModel(
    PRIMARY_MODEL,
    options.primary ?? [{ text: JSON.stringify(VALID_OUTPUT) }],
  );
  const fallback = new ScriptedModel(FALLBACK_MODEL, options.fallback ?? []);
  const counters = { bundleReads: 0, modelsCreated: 0, laneTokens: 0 };
  const logLines: string[] = [];
  const objects = new Map([[`${TENANT}/bundles/${bundle.bundleHash}.json`, JSON.stringify(bundle)]]);

  const deps: HostDeps = {
    config,
    logger: createLogger('debug', (line) => logLines.push(line)),
    clock,
    // A real timer: `withTimeout` races the work against it, so an instant sleep would time out everything.
    sleep: (ms, signal) => delay(ms, undefined, signal === undefined ? {} : { signal }),
    verifier: createPublicKeyVerifier(CELL_KEY.publicKeyBase64),
    bundles: createBundleStore(async (key) => {
      counters.bundleReads += 1;
      const text = objects.get(key);
      if (text === undefined) throw new Error('NoSuchKey');
      return text;
    }),
    laneTokens: {
      token: async () => {
        counters.laneTokens += 1;
        return 'lane-token-for-tests';
      },
    },
    gatewayFetch: gateway.fetch,
    createModel: (modelId): Model => {
      counters.modelsCreated += 1;
      if (modelId === PRIMARY_MODEL) return primary;
      if (modelId === FALLBACK_MODEL) return fallback;
      throw new Error(`no scripted model for ${modelId}`);
    },
    contextGraph: options.contextGraph,
    agentContextArn: async () => options.agentContextArn,
    modelRetry: { maxAttempts: 2, baseMs: 1, maxMs: 2 },
    maxInvocationMs: 60_000,
  };

  const host: TestHost = {
    deps,
    clock,
    gateway,
    bundle,
    primary,
    fallback,
    counters,
    logLines,
    runContext: (overrides = {}, signer = signerFor(CELL_KEY.privateKey)) =>
      signRunContext(
        signer,
        clock,
        RunContextInputSchema.parse(
          withoutUndefined({
            iss: ISSUER,
            tid: TENANT,
            env: ENVIRONMENT,
            run: RUN_ID,
            step: STEP_ID,
            wfv: 'manifest-discrepancy@1',
            bundle: bundle.bundleHash,
            ini: 'user-anna',
            obo: 'ops-analyst',
            tools: options.signedTools ?? agent.tools,
            conn: { tms: 'con_01JF4ZKF0W2T4Y6A8C0E3G5J7M' },
            limits: {},
            budget: 500,
            deadline: Math.floor(clock.now().getTime() / 1000) + 3600,
            gen: 0,
            lane: 'agent',
            ...overrides,
          }),
        ),
        { ttlSeconds: 600 },
      ),
    request: (token, overrides = {}) =>
      AgentInvocationSchema.parse({
        v: 1,
        runContext: token,
        bundleHash: bundle.bundleHash,
        agent: AGENT_REF,
        stepId: STEP_ID,
        input: { discrepancy: { shipmentRef: 'HSE-1042', containers: ['MSKU1234565'] } },
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        ...overrides,
      }),
    invoke: (body) =>
      handleInvocation(
        deps,
        body,
        { traceparent: undefined, sessionId: 'session-1' },
        new AbortController().signal,
      ),
    async run(input) {
      const { token } = await host.runContext();
      const response = await host.invoke(host.request(token, input === undefined ? {} : { input }));
      if (response.status !== 200 || !('stopReason' in response.body)) {
        throw new Error(`expected 200, got ${response.status}: ${JSON.stringify(response.body)}`);
      }
      return response.body;
    },
  };
  return host;
}
