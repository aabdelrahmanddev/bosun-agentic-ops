import {
  type ErrorCode,
  GATEWAY_HEADERS,
  type JsonObject,
  JsonObjectSchema,
  tenantObjectPrefix,
} from '@bosun/contracts';
import {
  type ApprovalTokenDenial,
  beginCall,
  beginDecisionError,
  describeError,
  sha256Hex,
  verifyApprovalToken,
  verifyRunContext,
} from '@bosun/core';
import { type ResolvedCall, requestTag, resolveCall } from './call.ts';
import { recordDecision } from './decisions.ts';
import type { Logger } from './logger.ts';
import type { InterceptorDeps, ObjectAccess, TimeLeft } from './ports.ts';
import { recordCall } from './recordings.ts';
import {
  answer,
  errorResult,
  forwardRequest,
  type InterceptorInput,
  InterceptorInputSchema,
  type InterceptorOutput,
  type JsonRpcRequest,
  jsonRpcResult,
  readHeader,
  withLedgerMeta,
} from './wire.ts';

/**
 * The gateway's REQUEST interceptor (§6.5, §10.2: fails closed). For every `tools/call` it verifies the run
 * context, holds the call to the step's allow-list and lane, verifies an approval token on the `approved`
 * lane, writes the platform's idempotency key over the key argument, and runs the ledger protocol before a
 * write may reach its target. Anything it cannot establish is a refusal: an MCP error result in place of the
 * target's, with a stable code and no internal detail.
 */

function refusal(
  body: JsonRpcRequest,
  code: ErrorCode,
  details: Parameters<typeof errorResult>[1],
): InterceptorOutput {
  return answer(jsonRpcResult(body.id, errorResult(code, details)));
}

function approvalCode(reason: ApprovalTokenDenial): ErrorCode {
  if (reason === 'missing') return 'approval_required';
  // The check could not be completed; a later attempt may pass it. The token was not spent.
  if (reason === 'verifier_error' || reason === 'nonce_store_error' || reason === 'internal_error') {
    return 'upstream_timeout';
  }
  return 'approval_invalid';
}

/** The result recorded for a committed write, checked against the hash its object key carries. */
async function recordedResult(
  deps: InterceptorDeps,
  objects: ObjectAccess,
  ref: string,
): Promise<JsonObject | undefined> {
  const prefix = tenantObjectPrefix(deps.env.BOSUN_TENANT_ID, deps.env.BOSUN_ENVIRONMENT);
  const hash = /\/results\/([0-9a-f]{64})\.json$/.exec(ref)?.[1];
  if (!ref.startsWith(prefix) || hash === undefined) return undefined;
  const text = await objects.getResult(ref);
  if (text === undefined || sha256Hex(text) !== hash) return undefined;
  const parsed = JsonObjectSchema.safeParse(JSON.parse(text));
  return parsed.success ? parsed.data : undefined;
}

/**
 * Lets a call through to the policy engine and the target, after recording it for replay. The decision is
 * taken before this runs. The recording is best effort and bounded by the time left (`recordings.ts`): a
 * failed or slow recording is logged and the call goes on, so it can neither change the decision nor hold the
 * call, and it cannot run the invocation into its fail-closed deadline.
 */
async function letThrough(
  deps: InterceptorDeps,
  body: JsonRpcRequest,
  call: ResolvedCall,
  logger: Logger,
  signal: AbortSignal,
  timeLeft: TimeLeft,
): Promise<InterceptorOutput> {
  await recordCall(deps, logger, signal, timeLeft, call, 'request_interceptor');
  return forwardRequest(withArguments(body, call.input));
}

async function handleWrite(
  deps: InterceptorDeps,
  body: JsonRpcRequest,
  call: ResolvedCall,
  logger: Logger,
  signal: AbortSignal,
  timeLeft: TimeLeft,
): Promise<InterceptorOutput> {
  const { write } = call;
  if (write === undefined) throw new Error('handleWrite called for a read');
  const ledger = deps.ledger({ claimTag: call.claimTag, signal });
  const objects = deps.objects(signal);
  const deny = async (code: ErrorCode, reason: string): Promise<InterceptorOutput> => {
    logger.info('call refused', { code, reason, tool: call.tool.mcpName, lane: call.lane });
    await recordDecision(deps, objects, logger, {
      requestTag: call.claimTag,
      claims: call.claims,
      lane: call.lane,
      tool: call.tool.mcpName,
      effect: 'deny',
      source: 'interceptor',
      reason,
    });
    return refusal(body, code, { reason, idempotencyKey: write.key });
  };

  if (call.lane === 'approved') {
    const approval = await verifyApprovalToken(
      deps.approvalVerifier,
      deps.clock,
      ledger,
      call.approvalToken,
      {
        issuer: deps.env.TOKEN_ISSUER,
        tenantId: deps.env.BOSUN_TENANT_ID,
        environment: deps.env.BOSUN_ENVIRONMENT,
        runId: call.claims.run,
        stepId: call.claims.step,
        actionHash: write.actionHash,
        usedFor: write.key,
      },
      signal,
    );
    if (!approval.ok) return deny(approvalCode(approval.reason), `approval.${approval.reason}`);
  }

  // The gateway retries an interceptor that failed or timed out, and it does not forward a request whose
  // interceptor did not answer. An entry this very request claimed is therefore the same attempt delivered
  // again, not a second one, and is let through again rather than reported as in flight.
  const claimed = await ledger.readClaim({
    tenantId: write.action.tenantId,
    environment: write.action.environment,
    idempotencyKey: write.key,
  });
  if (
    claimed !== undefined &&
    claimed.claimTag === call.claimTag &&
    claimed.entry.state === 'RESERVED' &&
    claimed.entry.actionHash === write.actionHash
  ) {
    logger.info('write let through again for a retried request', {
      tool: call.tool.mcpName,
      attempt: claimed.entry.attempts,
    });
    return letThrough(deps, body, call, logger, signal, timeLeft);
  }

  const decision = await beginCall(ledger, deps.clock, {
    action: write.action,
    tool: call.tool,
    runId: call.claims.run,
    stepId: call.claims.step,
    lane: call.lane,
    ...(write.limit === undefined ? {} : { limit: write.limit }),
    ...(deps.inFlightSeconds === undefined ? {} : { inFlightSeconds: deps.inFlightSeconds }),
    retainFrom: call.claims.deadline,
  });
  const fields = { tool: call.tool.mcpName, lane: call.lane, decision: decision.kind };

  switch (decision.kind) {
    case 'proceed':
      logger.info('write let through', { ...fields, attempt: decision.entry.attempts });
      return letThrough(deps, body, call, logger, signal, timeLeft);
    case 'replay': {
      const recorded = await recordedResult(deps, objects, decision.resultRef);
      if (recorded === undefined) {
        // The ledger says committed but the result cannot be read back intact: nothing is sent, and the
        // caller tries again later. Resending would be the blind retry the ledger exists to prevent.
        logger.error('recorded result unreadable', fields);
        return refusal(body, 'upstream_timeout', {
          reason: 'ledger.result_unreadable',
          idempotencyKey: write.key,
        });
      }
      logger.info('write replayed from the ledger', fields);
      const result = withLedgerMeta(recorded, {
        idempotencyKey: write.key,
        ledgerState: 'COMMITTED',
        replayed: true,
        resultRef: decision.resultRef,
      });
      return answer(jsonRpcResult(body.id, result));
    }
    case 'reconcile':
      if (decision.method === 'resend') {
        logger.info('write sent again with the same key', { ...fields, attempt: decision.entry.attempts });
        return letThrough(deps, body, call, logger, signal, timeLeft);
      }
      logger.info('write needs reconciling', { ...fields, method: decision.method });
      return refusal(body, decision.method === 'lookup' ? 'reconcile_required' : 'tool_outcome_unknown', {
        reason: `ledger.${decision.method}`,
        idempotencyKey: write.key,
        attempt: decision.entry.attempts,
        ledgerState: decision.entry.state,
        ...(decision.method === 'lookup' ? { reconcile: decision.reconcile } : {}),
      });
    case 'reject': {
      const code = beginDecisionError(decision)?.code ?? 'upstream_timeout';
      // A limit or a conflict is a decision about the call; an unavailable store is not.
      if (decision.reason === 'limit_exceeded' || decision.reason === 'idempotency_conflict') {
        return deny(code, `ledger.${decision.reason}`);
      }
      logger.info('write held back', { ...fields, reason: decision.reason });
      return refusal(body, code, { reason: `ledger.${decision.reason}`, idempotencyKey: write.key });
    }
  }
}

function withArguments(body: JsonRpcRequest, input: JsonObject): JsonRpcRequest {
  return { ...body, params: { ...(body.params ?? {}), arguments: input } };
}

/**
 * `tools/list` and the other MCP methods carry no tool call. A listing made with a run context must come
 * with a valid one; the response interceptor then narrows the list to the step's tools.
 */
async function handleOtherMethod(
  deps: InterceptorDeps,
  input: InterceptorInput,
  signal: AbortSignal,
): Promise<InterceptorOutput> {
  const { headers, body } = input.mcp.gatewayRequest;
  const token = readHeader(headers, GATEWAY_HEADERS.runContext);
  if (body.method !== 'tools/list' || token === undefined) return forwardRequest(body);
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
  if (verification.ok) return forwardRequest(body);
  return answer({
    jsonrpc: '2.0',
    id: body.id ?? null,
    error: { code: -32001, message: 'The listing carries no valid run context.' },
  });
}

export async function interceptRequest(
  deps: InterceptorDeps,
  event: unknown,
  signal: AbortSignal,
  timeLeft: TimeLeft = () => deps.deadlineMs,
): Promise<InterceptorOutput> {
  const parsed = InterceptorInputSchema.safeParse(event);
  if (!parsed.success) {
    deps.logger.warn('interceptor input not understood');
    return answer(jsonRpcResult(undefined, errorResult('validation', { reason: 'event.malformed' })));
  }
  const input = parsed.data;
  const { headers, body } = input.mcp.gatewayRequest;
  if (body.method !== 'tools/call') return handleOtherMethod(deps, input, signal);

  const resolution = await resolveCall(deps, { headers, body }, { signal });
  if (!resolution.ok) {
    const logger = deps.logger.child({
      ...(resolution.claims === undefined
        ? {}
        : { runId: resolution.claims.run, stepId: resolution.claims.step }),
    });
    logger.info('call refused', { code: resolution.code, reason: resolution.reason });
    const lane = resolution.claims?.lane;
    const token = readHeader(headers, GATEWAY_HEADERS.runContext);
    if (
      resolution.claims !== undefined &&
      lane !== undefined &&
      resolution.tool !== undefined &&
      token !== undefined
    ) {
      await recordDecision(deps, deps.objects(signal), logger, {
        requestTag: requestTag(token, body.id),
        claims: resolution.claims,
        lane,
        tool: resolution.tool.mcpName,
        effect: 'deny',
        source: 'interceptor',
        reason: resolution.reason,
      });
    }
    return refusal(body, resolution.code, {
      reason: resolution.reason,
      ...(resolution.key === undefined ? {} : { idempotencyKey: resolution.key }),
    });
  }

  const { call } = resolution;
  const logger = deps.logger.child({ runId: call.claims.run, stepId: call.claims.step });
  if (call.write === undefined) {
    logger.debug('read let through', { tool: call.tool.mcpName, lane: call.lane });
    return letThrough(deps, body, call, logger, signal, timeLeft);
  }
  try {
    return await handleWrite(deps, body, call, logger, signal, timeLeft);
  } catch (error) {
    logger.error('write check failed', { error: describeError(error).slice(0, 200) });
    return refusal(body, 'upstream_timeout', { reason: 'internal', idempotencyKey: call.write.key });
  }
}

/** The answer when the whole invocation ran out of time or failed: nothing is let through. */
export function requestFailure(event: unknown): InterceptorOutput {
  const id = idOf(event);
  return answer(jsonRpcResult(id, errorResult('upstream_timeout', { reason: 'deadline' })));
}

function idOf(event: unknown): string | number | undefined {
  const parsed = InterceptorInputSchema.safeParse(event);
  return parsed.success ? parsed.data.mcp.gatewayRequest.body.id : undefined;
}
