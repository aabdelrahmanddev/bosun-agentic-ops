import {
  type ConnectionId,
  type Environment,
  type Lane,
  LaneSchema,
  type McpToolName,
  McpToolNameSchema,
  PlatformError,
  policySessionId,
  type ReleaseBundle,
  RUN_CONTEXT_MAX_TTL_SECONDS,
  type RunContextClaims,
  RunContextClaimsSchema,
  type RunId,
  type StepId,
  splitMcpToolName,
  type TenantId,
  TOKEN_TYPES,
  type ToolDescriptor,
} from '@bosun/contracts';
import { isSideEffecting } from './action.ts';
import { type Clock, epochSeconds, type Signer, type Verifier } from './ports.ts';
import { openEnvelope, signClaims } from './signed-token.ts';

/**
 * The signed run context (§6.5, §9.1): how the executor tells the interceptor, through a header a model can
 * neither see nor change, which run and step a tool call belongs to and what that step may call.
 *
 * Verification never throws. Every way it can fail, including an error inside the verifier, is a denial with
 * a reason code (§10.2: the request interceptor fails closed).
 */

/** The claims the caller supplies; `typ`, `iat` and `exp` are set when signing. */
export type RunContextInput = Omit<RunContextClaims, 'typ' | 'iat' | 'exp'>;

/**
 * Builds the claims for one step of a run from the release bundle the run was started on: the step's tool
 * allow-list and durable limits, and the run's persona, budget and deadline.
 */
export function buildRunContextInput(source: {
  issuer: string;
  tenantId: TenantId;
  environment: Environment;
  runId: RunId;
  stepId: StepId;
  bundle: ReleaseBundle;
  /** Who or what started the run, from the execution input. */
  initiator: string;
  /** The connection deployed behind each gateway target. */
  connections: Readonly<Record<string, ConnectionId>>;
  /** `$$.Execution.StartTime`. The deadline counts from here. */
  startedAt: string;
  /** Policy-session generation; 0 until a policy change invalidates the session. */
  generation: number;
}): RunContextInput {
  const { bundle, stepId } = source;
  const binding = bundle.toolBindings.find((candidate) => candidate.stepId === stepId);
  if (bundle.plan === undefined || binding === undefined) {
    throw new PlatformError(
      'validation',
      `The bundle has no plan or no tool binding for the step "${stepId}".`,
    );
  }
  const started = Date.parse(source.startedAt);
  if (Number.isNaN(started))
    throw new PlatformError('validation', 'The start time of the run is not a date.');

  const conn: Record<string, ConnectionId> = {};
  for (const tool of binding.tools) {
    const { target } = splitMcpToolName(tool);
    const connection = Object.hasOwn(source.connections, target) ? source.connections[target] : undefined;
    if (connection === undefined) {
      throw new PlatformError('validation', `No connection is deployed for the target "${target}".`);
    }
    conn[target] = connection;
  }
  return RunContextClaimsSchema.omit({ typ: true, iat: true, exp: true }).parse({
    iss: source.issuer,
    tid: source.tenantId,
    env: source.environment,
    run: source.runId,
    step: stepId,
    wfv: bundle.manifest.workflow,
    bundle: bundle.bundleHash,
    ini: source.initiator,
    obo: bundle.plan.persona,
    tools: binding.tools,
    conn,
    limits: binding.limits,
    budget: bundle.plan.maxCostUsdCents,
    deadline: Math.floor(started / 1000) + bundle.plan.deadlineSeconds,
    gen: source.generation,
  });
}

/** Signs a run context for one step attempt. It lives for `ttlSeconds`, at most 15 minutes. */
export async function signRunContext(
  signer: Signer,
  clock: Clock,
  input: RunContextInput,
  options: { ttlSeconds?: number; signal?: AbortSignal } = {},
): Promise<{ token: string; claims: RunContextClaims }> {
  const ttlSeconds = options.ttlSeconds ?? RUN_CONTEXT_MAX_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > RUN_CONTEXT_MAX_TTL_SECONDS) {
    throw new PlatformError(
      'validation',
      `A run context lives for 1 to ${RUN_CONTEXT_MAX_TTL_SECONDS} seconds.`,
    );
  }
  const iat = epochSeconds(clock);
  const claims = RunContextClaimsSchema.parse({
    ...input,
    typ: TOKEN_TYPES.runContext,
    iat,
    exp: iat + ttlSeconds,
  });
  return { token: await signClaims(signer, claims, options.signal), claims };
}

export type RunContextDenial =
  | 'missing'
  | 'malformed'
  | 'bad_signature'
  | 'verifier_error'
  /** A token of another kind, for example an approval token presented as a run context. */
  | 'wrong_type'
  | 'invalid_claims'
  | 'wrong_issuer'
  /** Issued for another tenant than the one this interceptor was deployed for. */
  | 'wrong_tenant'
  | 'wrong_environment'
  | 'not_yet_valid'
  | 'expired'
  /** `exp - iat` is longer than a run context may live. */
  | 'lifetime_too_long'
  /** The run's deadline has passed. */
  | 'deadline_passed'
  /** The step header does not name the step the context was signed for. */
  | 'step_mismatch'
  /** The policy session header is not the session of this run and generation. */
  | 'session_mismatch'
  | 'internal_error';

export type RunContextVerification =
  | { readonly ok: true; readonly claims: RunContextClaims }
  | { readonly ok: false; readonly reason: RunContextDenial };

export interface RunContextExpectation {
  /** The only issuer accepted: the cell's. */
  readonly issuer: string;
  /** The tenant and environment the deployer set on this component. Never read from a request. */
  readonly tenantId: TenantId;
  readonly environment: Environment;
  /**
   * The step header and the policy session header of the request. The interceptor always passes them, absent
   * headers included, so a missing header is a mismatch. The agent host, which is handed the token directly,
   * leaves `headers` out.
   */
  readonly headers?: { readonly stepId: string | undefined; readonly policySessionId: string | undefined };
  /** Tolerated clock difference for `iat`, in seconds. */
  readonly clockSkewSeconds?: number;
}

const deny = (reason: RunContextDenial): RunContextVerification => ({ ok: false, reason });

/** Verifies a run context. Any failure, an unexpected error included, is a denial. */
export async function verifyRunContext(
  verifier: Verifier,
  clock: Clock,
  token: string | undefined,
  expected: RunContextExpectation,
  signal?: AbortSignal,
): Promise<RunContextVerification> {
  try {
    if (token === undefined || token === '') return deny('missing');
    const opened = await openEnvelope(verifier, token, signal);
    if (!opened.ok) return deny(opened.reason);
    if (opened.claims.typ !== TOKEN_TYPES.runContext) return deny('wrong_type');
    const parsed = RunContextClaimsSchema.safeParse(opened.claims);
    if (!parsed.success) return deny('invalid_claims');
    const claims = parsed.data;

    if (claims.iss !== expected.issuer) return deny('wrong_issuer');
    if (claims.tid !== expected.tenantId) return deny('wrong_tenant');
    if (claims.env !== expected.environment) return deny('wrong_environment');

    const now = epochSeconds(clock);
    if (claims.iat > now + (expected.clockSkewSeconds ?? 0)) return deny('not_yet_valid');
    if (claims.exp <= now) return deny('expired');
    if (claims.exp - claims.iat > RUN_CONTEXT_MAX_TTL_SECONDS || claims.exp <= claims.iat) {
      return deny('lifetime_too_long');
    }
    if (claims.deadline <= now) return deny('deadline_passed');

    if (expected.headers !== undefined) {
      if (expected.headers.stepId !== claims.step) return deny('step_mismatch');
      if (expected.headers.policySessionId !== policySessionId(claims.run, claims.gen)) {
        return deny('session_mismatch');
      }
    }
    return { ok: true, claims };
  } catch {
    return deny('internal_error');
  }
}

export type CallAuthorization =
  | { readonly allowed: true; readonly tool: McpToolName; readonly connectionId: ConnectionId }
  | {
      readonly allowed: false;
      /**
       * - `unknown_tool`: the name is not a gateway tool name.
       * - `tool_not_in_step`: the step's allow-list does not contain the tool.
       * - `no_connection`: the context names no connection for the tool's target.
       * - `lane_forbids_tool`: the lane may not call a tool of this risk class.
       */
      readonly reason: 'unknown_tool' | 'tool_not_in_step' | 'no_connection' | 'lane_forbids_tool';
    };

/**
 * Says whether the step a verified run context was signed for may call a tool at all, on a lane.
 *
 * With the tool's descriptor, the lane rule of §6.4 is applied as well: the `agent` lane reaches only reads
 * and low-risk writes, whatever the allow-list says, and the `approved` lane exists only for writes.
 */
export function authorizeCall(
  claims: RunContextClaims,
  toolName: string,
  lane: Lane,
  descriptor?: Pick<ToolDescriptor, 'mcpName' | 'risk'>,
): CallAuthorization {
  const tool = McpToolNameSchema.safeParse(toolName);
  if (!tool.success || !LaneSchema.safeParse(lane).success) return { allowed: false, reason: 'unknown_tool' };
  if (!claims.tools.includes(tool.data)) return { allowed: false, reason: 'tool_not_in_step' };

  if (descriptor !== undefined) {
    if (descriptor.mcpName !== tool.data) return { allowed: false, reason: 'unknown_tool' };
    if (lane === 'agent' && descriptor.risk !== 'read' && descriptor.risk !== 'low') {
      return { allowed: false, reason: 'lane_forbids_tool' };
    }
    if (lane === 'approved' && !isSideEffecting(descriptor))
      return { allowed: false, reason: 'lane_forbids_tool' };
  }

  const { target } = splitMcpToolName(tool.data);
  const connectionId = Object.hasOwn(claims.conn, target) ? claims.conn[target] : undefined;
  if (connectionId === undefined) return { allowed: false, reason: 'no_connection' };
  return { allowed: true, tool: tool.data, connectionId };
}
