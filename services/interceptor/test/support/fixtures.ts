import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import {
  type ApprovalTokenClaims,
  ApprovalTokenClaimsSchema,
  ConnectionIdSchema,
  DEMO_TOOL_CATALOGUE,
  type Environment,
  GATEWAY_HEADERS,
  IdempotencyKeySchema,
  type InterceptorEnv,
  InterceptorEnvSchema,
  type JsonObject,
  type Lane,
  type McpToolName,
  McpToolNameSchema,
  payloadObjectPrefix,
  policySessionId,
  RunContextClaimsSchema,
  RunIdSchema,
  StepIdSchema,
  type TenantId,
  TenantIdSchema,
  TOKEN_TYPES,
  type ToolDescriptor,
} from '@bosun/contracts';
import { type RunContextInput, type Signer, signClaims, signRunContext } from '@bosun/core';
import { publicKeyVerifier } from '../../src/adapters/public-key-verifier.ts';
import { createLogger } from '../../src/logger.ts';
import type { InterceptorDeps } from '../../src/ports.ts';
import { FakeClock, MemoryLedger, MemoryObjects } from './memory.ts';

export const TENANT = TenantIdSchema.parse('hanse');
export const OTHER_TENANT = TenantIdSchema.parse('northwind');
export const RUN_ID = RunIdSchema.parse('run_01JF4ZK8Q2N7M3X5V9B6C0D1EH');
export const OTHER_RUN_ID = RunIdSchema.parse('run_01JF4ZK8Q2N7M3X5V9B6C0D1EJ');
export const STEP = StepIdSchema.parse('post-fees');
export const OTHER_STEP = StepIdSchema.parse('notify');
export const TMS_CONNECTION = ConnectionIdSchema.parse('con_01JF4ZKF0W2T4Y6A8C0E3G5J7M');
export const ISSUER = 'bosun-dev';
export const tool = (name: string): McpToolName => McpToolNameSchema.parse(name);

/** An ECDSA P-256 key pair, as KMS `ECC_NIST_P256` keys are, with a signer that signs like KMS does. */
export function keyPair(keyId: string): { signer: Signer; publicKey: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return {
    privateKey,
    publicKey: Buffer.from(der).toString('base64'),
    signer: { keyId, sign: async (message) => new Uint8Array(sign('sha256', message, privateKey)) },
  };
}

export const runContextKeys = keyPair('alias-bosun-dev-run-context');
export const approvalKeys = keyPair('alias-bosun-dev-approval');

export function interceptorEnv(overrides: Partial<Record<string, string>> = {}): InterceptorEnv {
  return InterceptorEnvSchema.parse({
    BOSUN_STAGE: 'dev',
    AWS_REGION: 'eu-central-1',
    LOG_LEVEL: 'error',
    BOSUN_TENANT_ID: TENANT,
    BOSUN_ENVIRONMENT: 'test',
    LEDGER_TABLE: 'bosun-dev-ledger-test',
    DATA_BUCKET: 'bosun-dev-data',
    TENANT_SESSION_ROLE_ARN: 'arn:aws:iam::111122223333:role/bosun-dev-tenant-session',
    TOKEN_ISSUER: ISSUER,
    RUN_CONTEXT_PUBLIC_KEY: runContextKeys.publicKey,
    APPROVAL_PUBLIC_KEY: approvalKeys.publicKey,
    ...overrides,
  });
}

export interface Harness {
  readonly deps: InterceptorDeps;
  readonly clock: FakeClock;
  readonly ledger: MemoryLedger;
  readonly objects: MemoryObjects;
  readonly logLines: string[];
}

export function harness(options: { inFlightSeconds?: number; deadlineMs?: number } = {}): Harness {
  const env = interceptorEnv();
  const clock = new FakeClock();
  const ledger = new MemoryLedger();
  const objects = new MemoryObjects();
  const logLines: string[] = [];
  const deps: InterceptorDeps = {
    env,
    clock,
    runContextVerifier: publicKeyVerifier(env.RUN_CONTEXT_PUBLIC_KEY),
    approvalVerifier: publicKeyVerifier(env.APPROVAL_PUBLIC_KEY),
    ledger: ({ claimTag, signal }) => ledger.access(claimTag, signal),
    objects: () =>
      objects.access((runId) => payloadObjectPrefix(env.BOSUN_TENANT_ID, env.BOSUN_ENVIRONMENT, runId)),
    logger: createLogger({
      level: 'debug',
      service: 'interceptor-test',
      write: (line) => logLines.push(line),
      now: () => clock.now(),
    }),
    sleep: (milliseconds, signal) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, milliseconds);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        });
      }),
    deadlineMs: options.deadlineMs ?? 2000,
    ...(options.inFlightSeconds === undefined ? {} : { inFlightSeconds: options.inFlightSeconds }),
  };
  return { deps, clock, ledger, objects, logLines };
}

export interface ContextOptions {
  readonly tenantId?: TenantId;
  readonly environment?: Environment;
  readonly runId?: typeof RUN_ID;
  readonly stepId?: typeof STEP;
  readonly lane?: Lane | undefined;
  readonly tools?: readonly string[];
  readonly limits?: Readonly<Record<string, { readonly sumMinor?: number; readonly count?: number }>>;
  readonly issuer?: string;
  readonly ttlSeconds?: number;
  readonly signer?: Signer;
  readonly deadline?: number;
  /** The policy-session generation; 0 when absent. */
  readonly gen?: number;
}

const DEFAULT_TOOLS = [
  'tms___postCharge',
  'tms___voidCharge',
  'tms___getShipment',
  'tms___createException',
  'tms___findChange',
  'tms___cancelShipment',
  'slack___postMessage',
];

/** A run context as the executor signs it for one step. */
export async function runContext(clock: FakeClock, options: ContextOptions = {}): Promise<string> {
  const now = Math.floor(clock.now().getTime() / 1000);
  const input: RunContextInput = RunContextClaimsSchema.omit({ typ: true, iat: true, exp: true }).parse({
    iss: options.issuer ?? ISSUER,
    tid: options.tenantId ?? TENANT,
    env: options.environment ?? 'test',
    run: options.runId ?? RUN_ID,
    step: options.stepId ?? STEP,
    ...(options.lane === undefined && 'lane' in options ? {} : { lane: options.lane ?? 'step' }),
    wfv: 'manifest-discrepancy@7',
    bundle: 'b'.repeat(64),
    ini: 'hook_manifest',
    obo: 'freight-ops',
    tools: options.tools ?? DEFAULT_TOOLS,
    conn: { tms: TMS_CONNECTION, slack: 'con_01JF4ZKF0W2T4Y6A8C0E3G5J7N' },
    limits: options.limits ?? {},
    budget: 500,
    deadline: options.deadline ?? now + 3600,
    gen: options.gen ?? 0,
  });
  const { token } = await signRunContext(options.signer ?? runContextKeys.signer, clock, input, {
    ttlSeconds: options.ttlSeconds ?? 900,
  });
  return token;
}

/** An approval token as the control plane mints it for one denied call. */
export async function approvalToken(
  clock: FakeClock,
  claims: Partial<ApprovalTokenClaims> & Pick<ApprovalTokenClaims, 'ah'>,
  signer: Signer = approvalKeys.signer,
): Promise<string> {
  const now = Math.floor(clock.now().getTime() / 1000);
  const full = ApprovalTokenClaimsSchema.parse({
    typ: TOKEN_TYPES.approval,
    iss: ISSUER,
    tid: TENANT,
    env: 'test',
    run: RUN_ID,
    step: STEP,
    aid: 'apr_01JF4ZKB7T0R2W4Y6A8C1E3G5J',
    apr: 'usr_approver',
    nonce: 'bm9uY2Utb2YtdGhpcy10b2tlbg',
    iat: now,
    exp: now + 3600,
    ...claims,
  });
  return signClaims(signer, full);
}

export interface CallOptions {
  readonly runContext?: string;
  readonly stepId?: string;
  readonly sessionId?: string;
  readonly idempotencyKey?: string;
  readonly approvalToken?: string;
  readonly authorization?: string;
  readonly id?: number;
  readonly omitHeaders?: boolean;
}

export function headers(options: CallOptions): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...(options.runContext === undefined ? {} : { [GATEWAY_HEADERS.runContext]: options.runContext }),
    [GATEWAY_HEADERS.stepId]: options.stepId ?? STEP,
    [GATEWAY_HEADERS.policySessionId]: options.sessionId ?? policySessionId(RUN_ID, 0),
    ...(options.idempotencyKey === undefined
      ? {}
      : { [GATEWAY_HEADERS.idempotencyKey]: options.idempotencyKey }),
    ...(options.approvalToken === undefined
      ? {}
      : { [GATEWAY_HEADERS.approvalToken]: options.approvalToken }),
    ...(options.authorization === undefined ? {} : { Authorization: options.authorization }),
  };
}

/** The REQUEST interceptor's input for one `tools/call`, in the verified shape. */
export function requestEvent(name: string, args: JsonObject, options: CallOptions = {}): JsonObject {
  const body = {
    jsonrpc: '2.0',
    id: options.id ?? 1,
    method: 'tools/call',
    params: { name, arguments: args },
  };
  return {
    interceptorInputVersion: '1.0',
    mcp: {
      rawGatewayRequest: { body: JSON.stringify(body) },
      gatewayRequest: {
        path: '/mcp',
        httpMethod: 'POST',
        ...(options.omitHeaders === true ? {} : { headers: headers(options) }),
        body,
      },
    },
  };
}

/** The RESPONSE interceptor's input: the request as it went, plus what came back. */
export function responseEvent(request: JsonObject, statusCode: number, body: JsonObject): JsonObject {
  const mcp = request.mcp;
  if (typeof mcp !== 'object' || mcp === null || Array.isArray(mcp)) throw new Error('not an event');
  return { ...request, mcp: { ...mcp, gatewayResponse: { statusCode, headers: {}, body } } };
}

export const CHARGE = {
  reference: 'HF-SEA-10023',
  containerNo: 'MSKU1234565',
  chargeType: 'REWEIGH_FEE',
  amountMinor: 18_000,
  currency: 'EUR',
} as const satisfies JsonObject;

/** The key the executor derives for the step `post-fees` of the run (`step:<step>:<hash>`). */
export const STEP_KEY = IdempotencyKeySchema.parse(`step:${STEP}:${'c'.repeat(64)}`);

/** A tool of the catalogue, by name. */
export function descriptor(name: string): ToolDescriptor {
  const found = DEMO_TOOL_CATALOGUE.find((candidate) => candidate.mcpName === name);
  if (found === undefined) throw new Error(`no tool ${name}`);
  return found;
}
