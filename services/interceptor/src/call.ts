import {
  type Action,
  type ConnectionId,
  DEMO_TOOL_CATALOGUE,
  DERIVED_KEY_PATTERN,
  DemoToolInputs,
  type DurableLimit,
  type ErrorCode,
  GATEWAY_HEADERS,
  type IdempotencyKey,
  IdempotencyKeySchema,
  type InterceptorEnv,
  type JsonObject,
  type Lane,
  laneFromScopeClaim,
  type RunContextClaims,
  type Sha256Hex,
  type ToolDescriptor,
} from '@bosun/contracts';
import {
  actionHash,
  applyIdempotencyKey,
  authorizeCall,
  buildAction,
  type Clock,
  deriveAgentCallKey,
  fromBase64Url,
  isSideEffecting,
  monetaryAmount,
  type RunContextDenial,
  sha256Hex,
  utf8Text,
  type Verifier,
  verifyRunContext,
} from '@bosun/core';
import type { z } from 'zod';
import type { JsonRpcRequest } from './wire.ts';
import { readHeader, ToolCallParamsSchema } from './wire.ts';

/**
 * Everything both interceptors establish about one `tools/call` before they act on it: the verified run
 * context, the lane, the tool, and for a write the platform's key and the canonical action. The request and
 * the response interceptor run this same function on the same request, so they always agree on the ledger
 * key and the action hash without passing anything between them.
 */

export interface CallDeps {
  readonly env: Pick<InterceptorEnv, 'BOSUN_TENANT_ID' | 'BOSUN_ENVIRONMENT' | 'TOKEN_ISSUER'>;
  readonly clock: Clock;
  readonly runContextVerifier: Verifier;
}

export interface WriteCall {
  readonly key: IdempotencyKey;
  readonly action: Action;
  readonly actionHash: Sha256Hex;
  readonly amountMinor?: number;
  /** The run's durable limit for the tool, from the signed run context. */
  readonly limit?: DurableLimit;
}

export interface ResolvedCall {
  readonly claims: RunContextClaims;
  readonly lane: Lane;
  readonly tool: ToolDescriptor;
  readonly connectionId: ConnectionId;
  /** The arguments to send: the caller's, with the platform's key written into the key argument. */
  readonly input: JsonObject;
  /** Present for a side-effecting tool. */
  readonly write?: WriteCall;
  readonly approvalToken?: string;
  readonly policySessionId: string;
  /**
   * Identifies this request (its run context and JSON-RPC id). Stored with the ledger entry when this
   * request claims it, so the response interceptor can tell its own attempt from a later one.
   */
  readonly claimTag: string;
}

export interface Refusal {
  readonly code: ErrorCode;
  /** A stable identifier of the failed check: `run_context.expired`, `call.tool_not_in_step`. */
  readonly reason: string;
  /** Present when the run context was verified, so the refusal can be recorded against the run. */
  readonly claims?: RunContextClaims;
  /** Present when the tool name is in the catalogue. */
  readonly tool?: ToolDescriptor;
  readonly key?: IdempotencyKey;
}

export type Resolution =
  { readonly ok: true; readonly call: ResolvedCall } | ({ readonly ok: false } & Refusal);

function refuse(refusal: Refusal): Resolution {
  return { ok: false, ...refusal };
}

function runContextCode(reason: RunContextDenial): ErrorCode {
  if (reason === 'deadline_passed') return 'deadline_exceeded';
  // The verifier could not answer: nothing is known against the call, and nothing was sent.
  if (reason === 'verifier_error' || reason === 'internal_error') return 'upstream_timeout';
  return 'unauthenticated';
}

const INPUT_SCHEMAS = new Map<string, z.ZodType>(Object.entries(DemoToolInputs));

/** The catalogue's descriptor of a tool name as the caller sent it. */
export function catalogueTool(name: string): ToolDescriptor | undefined {
  return DEMO_TOOL_CATALOGUE.find((tool) => tool.mcpName === name);
}

/**
 * The catalogue's full argument schema, which the gateway's target definitions carry only in part (lengths
 * and formats are checked here). A tool without one is refused: there is nothing to check its input with.
 */
function inputIsValid(tool: ToolDescriptor, input: JsonObject): boolean {
  return INPUT_SCHEMAS.get(tool.mcpName)?.safeParse(input).success === true;
}

/**
 * The lane named by the inbound token's `scope` claim, read without verifying the token. It is used only to
 * refuse a call whose token and run context name different lanes; it never lets anything through.
 */
export function unverifiedInboundLane(authorization: string | undefined): Lane | undefined {
  if (authorization === undefined) return undefined;
  const match = /^Bearer\s+([^.\s]+)\.([^.\s]+)\.[^.\s]*$/i.exec(authorization.trim());
  const payload = match?.[2];
  if (payload === undefined) return undefined;
  try {
    const claims: unknown = JSON.parse(utf8Text(fromBase64Url(payload)));
    if (typeof claims !== 'object' || claims === null || !('scope' in claims)) return undefined;
    const { scope } = claims;
    return typeof scope === 'string' ? laneFromScopeClaim(scope) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a key from the executor's header may be used by this step. The executor derives it with core's
 * `prepareToolCall` or `prepareCompensation`; the check holds it to the step the run context was signed for,
 * so a context for one step cannot spend another step's key.
 */
function keyBelongsToStep(key: string, stepId: string): boolean {
  const own = (candidate: string): boolean =>
    candidate.startsWith(`step:${stepId}:`) || candidate.startsWith('biz:');
  return own(key) || (key.startsWith('comp:') && own(key.slice('comp:'.length)));
}

/** Identifies one request: its run context and its JSON-RPC id. A gateway retry of it has the same tag. */
export function requestTag(runContextToken: string, id: string | number | undefined): string {
  return sha256Hex(`${runContextToken}\n${String(id ?? '')}`);
}

export async function resolveCall(
  deps: CallDeps,
  request: {
    readonly headers: Readonly<Record<string, string | readonly string[]>> | undefined;
    readonly body: JsonRpcRequest;
  },
  options: { readonly clock?: Clock; readonly signal?: AbortSignal } = {},
): Promise<Resolution> {
  const { env } = deps;
  const params = ToolCallParamsSchema.safeParse(request.body.params);
  if (!params.success) return refuse({ code: 'validation', reason: 'call.malformed' });
  const toolName = params.data.name;
  const catalogued = catalogueTool(toolName);

  const header = (name: string): string | undefined => readHeader(request.headers, name);
  const token = header(GATEWAY_HEADERS.runContext);
  const sessionId = header(GATEWAY_HEADERS.policySessionId);
  const verification = await verifyRunContext(
    deps.runContextVerifier,
    options.clock ?? deps.clock,
    token,
    {
      issuer: env.TOKEN_ISSUER,
      tenantId: env.BOSUN_TENANT_ID,
      environment: env.BOSUN_ENVIRONMENT,
      headers: { stepId: header(GATEWAY_HEADERS.stepId), policySessionId: sessionId },
    },
    options.signal,
  );
  if (!verification.ok) {
    return refuse({
      code: runContextCode(verification.reason),
      reason: `run_context.${verification.reason}`,
      ...(catalogued === undefined ? {} : { tool: catalogued }),
    });
  }
  const { claims } = verification;
  const known = { claims, ...(catalogued === undefined ? {} : { tool: catalogued }) };
  // Both values were just compared by `verifyRunContext`; this narrows their types.
  if (token === undefined || sessionId === undefined) {
    return refuse({ code: 'unauthenticated', reason: 'run_context.missing', ...known });
  }

  const lane = claims.lane;
  if (lane === undefined) return refuse({ code: 'unauthenticated', reason: 'run_context.no_lane', ...known });
  const inbound = unverifiedInboundLane(header('authorization'));
  if (inbound !== undefined && inbound !== lane) {
    return refuse({ code: 'forbidden', reason: 'lane.mismatch', ...known });
  }

  if (catalogued === undefined) return refuse({ code: 'forbidden', reason: 'tool.unknown', claims });
  const tool = catalogued;
  const authorization = authorizeCall(claims, toolName, lane, tool);
  if (!authorization.allowed) {
    return refuse({ code: 'forbidden', reason: `call.${authorization.reason}`, ...known });
  }

  const approvalToken = header(GATEWAY_HEADERS.approvalToken);
  if (lane === 'approved' && approvalToken === undefined) {
    return refuse({ code: 'approval_required', reason: 'approval.missing', ...known });
  }
  if (lane !== 'approved' && approvalToken !== undefined) {
    return refuse({ code: 'forbidden', reason: 'approval.unexpected', ...known });
  }

  const args = params.data.arguments ?? {};
  const claimTag = requestTag(token, request.body.id);
  const base = {
    claims,
    lane,
    tool,
    connectionId: authorization.connectionId,
    policySessionId: sessionId,
    claimTag,
    ...(approvalToken === undefined ? {} : { approvalToken }),
  };

  if (!isSideEffecting(tool)) {
    if (!inputIsValid(tool, args)) return refuse({ code: 'validation', reason: 'input.invalid', ...known });
    return { ok: true, call: { ...base, input: args } };
  }

  let key: IdempotencyKey;
  if (lane === 'agent') {
    // The agent host sends no key; one is derived from the call itself, so a restarted agent step that
    // repeats the call finds its recorded result. A key the model put in the arguments is discarded.
    key = deriveAgentCallKey({
      tenantId: env.BOSUN_TENANT_ID,
      environment: env.BOSUN_ENVIRONMENT,
      runId: claims.run,
      stepId: claims.step,
      tool,
      input: args,
    });
  } else {
    const fromHeader = header(GATEWAY_HEADERS.idempotencyKey);
    const parsed = IdempotencyKeySchema.safeParse(fromHeader);
    if (
      !parsed.success ||
      !DERIVED_KEY_PATTERN.test(parsed.data) ||
      !keyBelongsToStep(parsed.data, claims.step)
    ) {
      return refuse({ code: 'validation', reason: 'idempotency_key.invalid', ...known });
    }
    key = parsed.data;
  }

  const input = applyIdempotencyKey(tool, args, key);
  if (!inputIsValid(tool, input))
    return refuse({ code: 'validation', reason: 'input.invalid', ...known, key });
  let amountMinor: number | undefined;
  let action: Action;
  try {
    action = buildAction({
      tenantId: env.BOSUN_TENANT_ID,
      environment: env.BOSUN_ENVIRONMENT,
      tool,
      input: args,
      idempotencyKey: key,
      connectionId: authorization.connectionId,
    });
    amountMinor = monetaryAmount(tool, action.input)?.amountMinor;
  } catch {
    return refuse({ code: 'validation', reason: 'input.invalid', ...known, key });
  }
  const limit = Object.hasOwn(claims.limits, tool.mcpName) ? claims.limits[tool.mcpName] : undefined;
  return {
    ok: true,
    call: {
      ...base,
      input: action.input,
      write: {
        key,
        action,
        actionHash: actionHash(action),
        ...(amountMinor === undefined ? {} : { amountMinor }),
        ...(limit === undefined ? {} : { limit }),
      },
    },
  };
}
