import {
  GATEWAY_HEADERS,
  type JsonObject,
  JsonObjectSchema,
  type JsonValue,
  type ToolDescriptor,
} from '@bosun/contracts';
import {
  type Clock,
  classifyToolResponse,
  completeCall,
  describeError,
  GATEWAY_DENIAL_TEXT,
  isSideEffecting,
  type ToolResponseClass,
  verifyRunContext,
} from '@bosun/core';
import { catalogueTool, type ResolvedCall, resolveCall } from './call.ts';
import { recordDecision } from './decisions.ts';
import type { Logger } from './logger.ts';
import type { InterceptorDeps } from './ports.ts';
import {
  answer,
  errorResult,
  type InterceptorInput,
  InterceptorInputSchema,
  type InterceptorOutput,
  isOwnAnswer,
  jsonRpcResult,
  readHeader,
  textOf,
  withLedgerMeta,
} from './wire.ts';

/**
 * The gateway's RESPONSE interceptor (§6.3 step 5). For a write it classifies what came back, stores the
 * result under the tenant's prefix (its key is the SHA-256 of its bytes), and settles the ledger entry and
 * the durable counter with `completeCall`. A response that does not establish the outcome reaches the caller
 * as "outcome unknown", never as "failed", so the caller goes back through the ledger instead of resending.
 */

/**
 * How long after its expiry a run context still identifies the call it was sent with. The call was let
 * through while the context was valid; its response may arrive later and must still be recorded.
 */
const RESPONSE_GRACE_SECONDS = 300;

/**
 * The fixed text of a policy refusal (aws-interfaces.md: "an MCP result with isError: true and a fixed
 * text"). Only an exact match counts as "not dispatched": anything else that says it failed may have come
 * from the target after it acted.
 */
function isGatewayDenial(result: JsonObject): boolean {
  if (result.isError !== true || result.structuredContent !== undefined) return false;
  const texts = textOf(result);
  return texts.length === 1 && texts[0]?.trim() === GATEWAY_DENIAL_TEXT;
}

function resultOf(body: JsonValue | undefined): JsonObject | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const parsed = JsonObjectSchema.safeParse(body.result);
  return parsed.success ? parsed.data : undefined;
}

function idOf(
  body: JsonValue | undefined,
  fallback: string | number | undefined,
): string | number | undefined {
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const { id } = body;
    if (typeof id === 'string' || typeof id === 'number') return id;
  }
  return fallback;
}

/** How the ledger will settle an open outcome of this tool, as core's `completeCall` decides it. */
function nextStepOf(tool: ToolDescriptor): 'resend' | 'lookup' | 'manual' {
  if (tool.idempotency.mode === 'native') return 'resend';
  return tool.idempotency.mode === 'lookup' && tool.reconcile !== undefined ? 'lookup' : 'manual';
}

/** The answer for a write whose outcome this invocation could not record: go back through the ledger. */
function outcomeUnknown(
  id: string | number | undefined,
  next: 'resend' | 'lookup' | 'manual',
  details: { readonly idempotencyKey?: string; readonly attempt?: number; readonly reason: string },
): InterceptorOutput {
  const code = next === 'manual' ? 'tool_outcome_unknown' : 'reconcile_required';
  return answer(
    jsonRpcResult(
      id,
      errorResult(code, {
        reason: details.reason,
        ...(details.idempotencyKey === undefined ? {} : { idempotencyKey: details.idempotencyKey }),
        ...(details.attempt === undefined ? {} : { attempt: details.attempt }),
      }),
    ),
  );
}

async function settleWrite(
  deps: InterceptorDeps,
  input: InterceptorInput,
  call: ResolvedCall,
  logger: Logger,
  signal: AbortSignal,
): Promise<InterceptorOutput> {
  const { write } = call;
  const response = input.mcp.gatewayResponse;
  if (write === undefined || response === undefined)
    throw new Error('settleWrite needs a write and a response');
  const id = idOf(response.body, input.mcp.gatewayRequest.body.id);
  const result = resultOf(response.body);
  const denied = result !== undefined && isGatewayDenial(result);
  const status = response.statusCode;
  const responseClass: ToolResponseClass = classifyToolResponse({
    dispatched: !denied,
    // No status of the target reaches the interceptor; a failed exchange with the gateway, or an answer
    // that is not a tool result, says nothing about whether the target acted.
    timedOut: result === undefined || status >= 500 || status === 408,
    isError: result?.isError === true,
  });
  const ledger = deps.ledger({ claimTag: call.claimTag, signal });
  const objects = deps.objects(signal);
  const key = {
    tenantId: write.action.tenantId,
    environment: write.action.environment,
    idempotencyKey: write.key,
  };
  const nextIfUnknown = nextStepOf(call.tool);
  const fields = { tool: call.tool.mcpName, lane: call.lane, response: responseClass };

  await recordDecision(deps, objects, logger, {
    requestTag: call.claimTag,
    claims: call.claims,
    lane: call.lane,
    tool: call.tool.mcpName,
    effect: denied ? 'deny' : 'allow',
    source: 'policy_engine',
  });

  const claimed = await ledger.readClaim(key);
  if (claimed === undefined) {
    logger.error('no ledger entry for a write response', fields);
    return outcomeUnknown(id, nextIfUnknown, { reason: 'ledger.no_entry', idempotencyKey: write.key });
  }
  // A failure or a time-out of an attempt the entry has moved on from says nothing about the attempt now on
  // its way; only a success is the truth about the effect whatever attempt carried it (core `completeCall`).
  if (responseClass !== 'success' && claimed.claimTag !== call.claimTag) {
    logger.warn('response of an earlier attempt ignored', fields);
    return outcomeUnknown(id, nextIfUnknown, { reason: 'ledger.stale_attempt', idempotencyKey: write.key });
  }
  const attempt = claimed.entry.attempts;

  if (responseClass === 'success' && result !== undefined) {
    const resultRef = await objects.putResult(call.claims.run, JSON.stringify(result));
    const completed = await completeCall(ledger, deps.clock, {
      key,
      actionHash: write.actionHash,
      attempt,
      tool: call.tool,
      response: 'success',
      resultRef,
      ...(write.amountMinor === undefined ? {} : { amountMinor: write.amountMinor }),
    });
    if (completed.outcome !== 'committed') {
      logger.error('success not recorded', { ...fields, outcome: completed.outcome });
      return outcomeUnknown(id, nextIfUnknown, { reason: 'ledger.not_recorded', idempotencyKey: write.key });
    }
    logger.info('write committed', { ...fields, attempt });
    return answer(
      jsonRpcResult(
        id,
        withLedgerMeta(result, {
          idempotencyKey: write.key,
          ledgerState: 'COMMITTED',
          replayed: false,
          resultRef: completed.resultRef,
        }),
      ),
      status,
    );
  }

  if (responseClass === 'definite_failure' && result !== undefined) {
    const completed = await completeCall(ledger, deps.clock, {
      key,
      actionHash: write.actionHash,
      attempt,
      tool: call.tool,
      response: 'definite_failure',
      failure: denied
        ? { code: 'policy_denied', message: 'Policy denied the call.' }
        : { code: 'tool_failed', message: 'The target rejected the call.' },
    });
    logger.info('write failed before any effect', { ...fields, outcome: completed.outcome });
    const ledgerState = completed.outcome === 'failed_definite' ? 'FAILED_DEFINITE' : claimed.entry.state;
    return answer(
      jsonRpcResult(id, withLedgerMeta(result, { idempotencyKey: write.key, ledgerState, replayed: false })),
      status,
    );
  }

  const completed = await completeCall(ledger, deps.clock, {
    key,
    actionHash: write.actionHash,
    attempt,
    tool: call.tool,
    response: 'unknown',
  });
  const next = completed.outcome === 'unknown' ? completed.next : nextIfUnknown;
  logger.warn('write outcome unknown', { ...fields, next, status });
  return outcomeUnknown(id, next, { reason: `ledger.unknown_${next}`, idempotencyKey: write.key, attempt });
}

/** A listing made with a valid run context shows only the tools of that step. */
async function filterListing(
  deps: InterceptorDeps,
  input: InterceptorInput,
  signal: AbortSignal,
): Promise<InterceptorOutput> {
  const { headers } = input.mcp.gatewayRequest;
  const response = input.mcp.gatewayResponse;
  const passThrough = answer(response?.body ?? null, response?.statusCode ?? 502);
  const token = readHeader(headers, GATEWAY_HEADERS.runContext);
  if (token === undefined || response === undefined) return passThrough;
  // The listing is what the agent may call next, so it is filtered by a context that is valid now.
  const verification = await verifyRunContext(
    deps.runContextVerifier,
    deps.clock,
    token,
    {
      issuer: deps.env.TOKEN_ISSUER,
      tenantId: deps.env.BOSUN_TENANT_ID,
      environment: deps.env.BOSUN_ENVIRONMENT,
      headers: {
        stepId: readHeader(headers, GATEWAY_HEADERS.stepId),
        policySessionId: readHeader(headers, GATEWAY_HEADERS.policySessionId),
      },
    },
    signal,
  );
  const body = response.body;
  const result = resultOf(body);
  const id = idOf(body, input.mcp.gatewayRequest.body.id);
  if (!verification.ok || result === undefined || !Array.isArray(result.tools)) {
    return answer(jsonRpcResult(id, { tools: [] }), response.statusCode);
  }
  const allowed = new Set<string>(verification.claims.tools);
  const tools = result.tools.filter(
    (tool) =>
      typeof tool === 'object' &&
      tool !== null &&
      !Array.isArray(tool) &&
      typeof tool.name === 'string' &&
      allowed.has(tool.name),
  );
  return answer(jsonRpcResult(id, { ...result, tools }), response.statusCode);
}

function graceClock(clock: Clock): Clock {
  return { now: () => new Date(clock.now().getTime() - RESPONSE_GRACE_SECONDS * 1000) };
}

export async function interceptResponse(
  deps: InterceptorDeps,
  event: unknown,
  signal: AbortSignal,
): Promise<InterceptorOutput> {
  const parsed = InterceptorInputSchema.safeParse(event);
  const response = parsed.success ? parsed.data.mcp.gatewayResponse : undefined;
  if (!parsed.success || response === undefined) {
    deps.logger.warn('interceptor input not understood');
    return answer(
      jsonRpcResult(undefined, errorResult('upstream_timeout', { reason: 'event.malformed' })),
      502,
    );
  }
  const input = parsed.data;
  const { headers, body: request } = input.mcp.gatewayRequest;
  const passThrough = answer(response.body ?? null, response.statusCode);
  if (request.method === 'tools/list') return filterListing(deps, input, signal);
  if (request.method !== 'tools/call') return passThrough;

  const result = resultOf(response.body);
  // The request interceptor's own refusals and replays are already the final answer.
  if (result !== undefined && isOwnAnswer(result)) return passThrough;

  // An expired context still names the call it was valid for; the response of that call is recorded.
  let resolution = await resolveCall(deps, { headers, body: request }, { signal });
  if (
    !resolution.ok &&
    (resolution.reason === 'run_context.expired' || resolution.reason === 'run_context.deadline_passed')
  ) {
    resolution = await resolveCall(
      deps,
      { headers, body: request },
      { signal, clock: graceClock(deps.clock) },
    );
  }
  if (!resolution.ok) {
    deps.logger.warn('response of an unresolvable call', { reason: resolution.reason });
    const tool = resolution.tool;
    // Without a verified call there is nothing to record against; a write's answer must not read as final.
    if (tool !== undefined && isSideEffecting(tool)) {
      return outcomeUnknown(idOf(response.body, request.id), nextStepOf(tool), { reason: 'call.unresolved' });
    }
    return passThrough;
  }
  const { call } = resolution;
  const logger = deps.logger.child({ runId: call.claims.run, stepId: call.claims.step });
  if (call.write === undefined) {
    await recordDecision(deps, deps.objects(signal), logger, {
      requestTag: call.claimTag,
      claims: call.claims,
      lane: call.lane,
      tool: call.tool.mcpName,
      effect: result !== undefined && isGatewayDenial(result) ? 'deny' : 'allow',
      source: 'policy_engine',
    });
    return passThrough;
  }
  try {
    return await settleWrite(deps, input, call, logger, signal);
  } catch (error) {
    logger.error('write outcome not recorded', { error: describeError(error).slice(0, 200) });
    return outcomeUnknown(idOf(response.body, request.id), nextStepOf(call.tool), {
      reason: 'ledger.unavailable',
      idempotencyKey: call.write.key,
    });
  }
}

/**
 * The answer when the whole invocation ran out of time or failed. For a write nothing was recorded, so the
 * caller is told the outcome is unknown; any other answer passes unchanged.
 */
export function responseFailure(event: unknown): InterceptorOutput {
  const parsed = InterceptorInputSchema.safeParse(event);
  const response = parsed.success ? parsed.data.mcp.gatewayResponse : undefined;
  if (!parsed.success || response === undefined) {
    return answer(jsonRpcResult(undefined, errorResult('upstream_timeout', { reason: 'deadline' })), 502);
  }
  const request = parsed.data.mcp.gatewayRequest.body;
  if (request.method === 'tools/list')
    return answer(jsonRpcResult(request.id, { tools: [] }), response.statusCode);
  const result = resultOf(response.body);
  const name = request.params?.name;
  const tool = typeof name === 'string' ? catalogueTool(name) : undefined;
  const ownAnswer = result !== undefined && isOwnAnswer(result);
  if (request.method !== 'tools/call' || tool === undefined || !isSideEffecting(tool) || ownAnswer) {
    return answer(response.body ?? null, response.statusCode);
  }
  return outcomeUnknown(idOf(response.body, request.id), nextStepOf(tool), { reason: 'deadline' });
}
