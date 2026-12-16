import {
  DEMO_TOOL_CATALOGUE,
  type ErrorCode,
  findTool,
  GATEWAY_HEADERS,
  GATEWAY_META_KEY,
  GatewayErrorBodySchema,
  type GatewayErrorDetails,
  type GatewayLedgerMeta,
  GatewayLedgerMetaSchema,
  type IdempotencyKey,
  type JsonObject,
  JsonObjectSchema,
  type JsonValue,
  JsonValueSchema,
  type Lane,
  type McpToolName,
  PlatformError,
  payloadObjectPrefix,
  policySessionId,
  RUN_CONTEXT_MAX_TTL_SECONDS,
  type Sha256Hex,
  STEP_ERRORS,
  type StepId,
  type ToolDescriptor,
} from '@bosun/contracts';
import {
  buildRunContextInput,
  GATEWAY_DENIAL_TEXT,
  isSideEffecting,
  markUnknown,
  RESEND_DENIED_REASON,
  resolveReconcile,
  StepError,
  sha256Hex,
  signRunContext,
} from '@bosun/core';
import type { GatewayAnswer } from './ports.ts';
import { checkDeadline, emit, reserveBudget, type TaskContext } from './run.ts';
import { inSpan, traceparentOf } from './tracing.ts';

/**
 * The governed tool path of the executor (§6.3, §6.4): every call goes to the tenant environment's gateway
 * with a run context the executor signs for this step and lane, the lane's bearer token, the policy session
 * and, for a write, the platform-derived idempotency key. The gateway, the policy engine and the interceptor
 * decide; this module only reads their answer, and never sends a write again unless the ledger says so.
 */

/** Leaves the gateway call time to answer before the task's own time-out. */
const CALL_MARGIN_MS = 5000;
const MAX_CALL_MS = 60_000;
/** A write and its reconcile read, at most twice, within one task attempt. */
const MAX_PASSES = 3;

/**
 * How many times one run may move to a new policy session. Each move starts Dogwood's session history from
 * nothing; the ledger's durable counters carry over, and this bound keeps a gateway that answers 409 again
 * and again from turning sessions over without end. Past it a 409 fails closed.
 */
export const MAX_POLICY_GENERATION = 5;

/**
 * Signs the run context of one step attempt. Agent sessions get the `agent` lane, which the host requires.
 * A caller that also sends the policy session header passes the generation it put there, so the two agree.
 */
export async function signStepContext(
  ctx: TaskContext,
  stepId: StepId,
  lane: Lane,
  ttlSeconds: number,
  generation?: number,
): Promise<string> {
  const input = buildRunContextInput({
    issuer: ctx.deps.issuer,
    tenantId: ctx.identity.tenantId,
    environment: ctx.identity.environment,
    runId: ctx.task.runId,
    stepId,
    bundle: ctx.bundle,
    initiator: ctx.task.run.initiator,
    connections: ctx.deployment.connections,
    startedAt: ctx.task.run.startedAt,
    generation: generation ?? (await ctx.scope.steps.generation(ctx.task.runId)),
  });
  const { token } = await signRunContext(
    ctx.deps.runContextSigner,
    ctx.deps.clock,
    { ...input, lane },
    { ttlSeconds: Math.min(RUN_CONTEXT_MAX_TTL_SECONDS, Math.max(60, ttlSeconds)), signal: ctx.signal },
  );
  return token;
}

/** What one gateway answer means. */
export type CallOutcome =
  | {
      readonly kind: 'success';
      readonly result: JsonObject;
      readonly output: JsonValue;
      readonly ledger?: GatewayLedgerMeta;
    }
  | { readonly kind: 'denied'; readonly code: ErrorCode; readonly reason: string }
  | { readonly kind: 'refused'; readonly code: ErrorCode; readonly details: GatewayErrorDetails }
  | { readonly kind: 'tool_error'; readonly result: JsonObject; readonly ledger?: GatewayLedgerMeta }
  | { readonly kind: 'transport'; readonly status?: number; readonly timedOut: boolean };

const DENIAL_CODES: ReadonlySet<ErrorCode> = new Set([
  'policy_denied',
  'approval_required',
  'approval_invalid',
]);

function textOf(result: JsonObject): string | undefined {
  const content = result.content;
  if (!Array.isArray(content)) return undefined;
  const texts = content.flatMap((block) => {
    const parsed = JsonObjectSchema.safeParse(block);
    return parsed.success && parsed.data.type === 'text' && typeof parsed.data.text === 'string'
      ? [parsed.data.text]
      : [];
  });
  return texts.length === 0 ? undefined : texts.join('');
}

function parseJson(text: string | undefined): JsonValue | undefined {
  if (text === undefined) return undefined;
  try {
    return JsonValueSchema.parse(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function ledgerMetaOf(result: JsonObject): GatewayLedgerMeta | undefined {
  const meta = JsonObjectSchema.safeParse(result._meta);
  if (!meta.success) return undefined;
  return GatewayLedgerMetaSchema.safeParse(meta.data[GATEWAY_META_KEY]).data;
}

/** The output of a successful call: the structured content if there is one, else the text as JSON or text. */
function outputOf(result: JsonObject): JsonValue {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = textOf(result);
  return parseJson(text) ?? { text: text ?? '' };
}

export function interpret(answer: GatewayAnswer): CallOutcome {
  if (answer.kind === 'transport') {
    return {
      kind: 'transport',
      timedOut: answer.timedOut,
      ...(answer.status === undefined ? {} : { status: answer.status }),
    };
  }
  const { result } = answer;
  const ledger = ledgerMetaOf(result);
  if (result.isError !== true) {
    return { kind: 'success', result, output: outputOf(result), ...(ledger === undefined ? {} : { ledger }) };
  }
  const text = textOf(result);
  // The policy engine's refusal: a fixed text and nothing else (aws-interfaces.md).
  if (text?.trim() === GATEWAY_DENIAL_TEXT)
    return { kind: 'denied', code: 'policy_denied', reason: 'policy_engine' };
  const refusal = GatewayErrorBodySchema.safeParse(parseJson(text));
  if (refusal.success) {
    const { code, details } = refusal.data.error;
    if (DENIAL_CODES.has(code)) return { kind: 'denied', code, reason: details.reason };
    return { kind: 'refused', code, details };
  }
  return { kind: 'tool_error', result, ...(ledger === undefined ? {} : { ledger }) };
}

export interface GovernedCall {
  readonly stepId: StepId;
  readonly itemKey?: string;
  readonly tool: ToolDescriptor;
  /** The arguments, with the key argument already set for a write. */
  readonly input: JsonObject;
  readonly idempotencyKey?: IdempotencyKey;
  readonly actionHash?: Sha256Hex;
  readonly amountMinor?: number;
  readonly lane: 'step' | 'approved';
  readonly approvalToken?: string;
  /** For mode `lookup`: the read that tells whether a write with this key landed. */
  readonly reconcile?: { readonly tool: McpToolName; readonly keyArgument: string };
  /** On the step's last attempt an open write is parked for a person, not left for a retry. */
  readonly lastAttempt: boolean;
  /** What the attempt has for the call, every pass and reconcile read of it together, in milliseconds. */
  readonly timeoutMs: number;
}

export type GovernedResult =
  | {
      readonly kind: 'success';
      readonly output: JsonValue;
      readonly result: JsonObject;
      readonly ledger?: GatewayLedgerMeta;
    }
  | { readonly kind: 'denied'; readonly code: ErrorCode; readonly reason: string };

/**
 * One call through the gateway, with the headers of the wire contract, inside a span. The generation is read
 * once and goes into both the signed run context and the policy session header: read twice, a concurrent
 * move between the reads would make them disagree, which the interceptor refuses.
 */
async function send(
  ctx: TaskContext,
  call: Pick<
    GovernedCall,
    'stepId' | 'tool' | 'input' | 'idempotencyKey' | 'lane' | 'approvalToken' | 'timeoutMs'
  >,
): Promise<{ outcome: CallOutcome; latencyMs: number; generation: number }> {
  const { deps, scope } = ctx;
  const timeoutMs = Math.max(1000, Math.min(MAX_CALL_MS, call.timeoutMs - CALL_MARGIN_MS));
  const generation = await scope.steps.generation(ctx.task.runId);
  const [url, token, runContext] = await Promise.all([
    scope.parameters.get('gateway-url'),
    deps.laneTokens.tokenFor(scope, call.lane, ctx.signal),
    signStepContext(ctx, call.stepId, call.lane, Math.ceil(timeoutMs / 1000) + 60, generation),
  ]);
  return inSpan(
    'bosun.tool.call',
    ctx.traceId,
    { 'bosun.tool': call.tool.mcpName, 'bosun.lane': call.lane, 'bosun.step': call.stepId },
    async (span) => {
      const traceparent = traceparentOf(span, ctx.traceId);
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        [GATEWAY_HEADERS.runContext]: runContext,
        [GATEWAY_HEADERS.stepId]: call.stepId,
        [GATEWAY_HEADERS.policySessionId]: policySessionId(ctx.task.runId, generation),
        ...(call.idempotencyKey === undefined
          ? {}
          : { [GATEWAY_HEADERS.idempotencyKey]: call.idempotencyKey }),
        ...(call.approvalToken === undefined ? {} : { [GATEWAY_HEADERS.approvalToken]: call.approvalToken }),
        ...(traceparent === undefined ? {} : { traceparent }),
      };
      const started = deps.clock.now().getTime();
      const answer = await deps.gateway.callTool({
        url,
        headers,
        name: call.tool.mcpName,
        arguments: call.input,
        timeoutMs,
        signal: ctx.signal,
      });
      return {
        outcome: interpret(answer),
        latencyMs: Math.max(0, deps.clock.now().getTime() - started),
        generation,
      };
    },
  );
}

/**
 * The gateway's status when a change of a temporal policy invalidated the policy session (§6.6, §10.3). The
 * request interceptor never answers with it: its refusals are MCP results.
 */
const SESSION_INVALIDATED = 409;

type CallIdentity = Pick<GovernedCall, 'stepId' | 'itemKey' | 'tool' | 'lane' | 'idempotencyKey'>;

/**
 * What the policy engine refused about this attempt, in plain language, when it refused it without the fixed
 * denial reaching the executor as one: a denial of a resend of an open write, which the response interceptor
 * answers as `reconcile_required` because the write's outcome stays open, and a refused policy session (409).
 * The decision record says `deny` for both, so the event does too; its outcome still says what is known of
 * the write.
 */
function engineRefusal(outcome: CallOutcome): string | undefined {
  if (
    outcome.kind === 'refused' &&
    outcome.code === 'reconcile_required' &&
    outcome.details.reason === RESEND_DENIED_REASON
  ) {
    return 'The gateway denied this resend. An earlier attempt may have landed, so the outcome of the write stays open.';
  }
  if (outcome.kind === 'transport' && outcome.status === SESSION_INVALIDATED) {
    return 'The gateway refused the policy session, so this attempt was not sent.';
  }
  return undefined;
}

function toolCalledEvent(call: CallIdentity, outcome: CallOutcome, latencyMs: number) {
  const write = call.idempotencyKey !== undefined;
  const refusal = engineRefusal(outcome);
  const decision: 'allowed' | 'denied' =
    outcome.kind === 'denied' || refusal !== undefined ? 'denied' : 'allowed';
  const ledger = outcome.kind === 'success' || outcome.kind === 'tool_error' ? outcome.ledger : undefined;
  const result = ((): 'succeeded' | 'failed' | 'replayed' | 'unknown' | 'not_called' => {
    switch (outcome.kind) {
      case 'success':
        return outcome.ledger?.replayed === true ? 'replayed' : 'succeeded';
      case 'denied':
        return 'not_called';
      case 'refused':
        return outcome.code === 'tool_outcome_unknown' || outcome.code === 'reconcile_required'
          ? 'unknown'
          : 'not_called';
      case 'tool_error':
        return write && outcome.ledger?.ledgerState !== 'FAILED_DEFINITE' ? 'unknown' : 'failed';
      case 'transport':
        // A refused session sent nothing; a write still goes back through the ledger to settle its outcome.
        if (write) return 'unknown';
        return outcome.status === SESSION_INVALIDATED ? 'not_called' : 'failed';
    }
  })();
  return {
    type: 'tool.called' as const,
    stepId: call.stepId,
    ...(call.itemKey === undefined ? {} : { itemKey: call.itemKey }),
    tool: call.tool.mcpName,
    lane: call.lane,
    decision,
    ...(outcome.kind === 'denied'
      ? {
          determiningPolicies: [
            outcome.reason === 'policy_engine' ? 'policy_engine' : `interceptor:${outcome.reason}`,
          ],
        }
      : {}),
    ...(refusal === undefined ? {} : { determiningPolicies: ['policy_engine'], reading: refusal }),
    outcome: result,
    ...(call.idempotencyKey === undefined ? {} : { idempotencyKey: call.idempotencyKey }),
    ...(ledger === undefined ? {} : { ledgerState: ledger.ledgerState }),
    latencyMs,
  };
}

/**
 * A write whose outcome is open. Before the last attempt it is retried, and the next attempt goes through
 * the ledger, which reconciles instead of resending blind. On the last attempt it is parked as `UNKNOWN`
 * for a person: the compensation chain skips an entry that is not committed, so it must not look reserved.
 */
async function openWrite(ctx: TaskContext, call: GovernedCall): Promise<never> {
  if (!call.lastAttempt || call.idempotencyKey === undefined || call.actionHash === undefined) {
    throw new PlatformError('reconcile_required', 'The outcome of the write is not established yet.');
  }
  try {
    await markUnknown(ctx.scope.ledger, ctx.deps.clock, {
      key: {
        tenantId: ctx.identity.tenantId,
        environment: ctx.identity.environment,
        idempotencyKey: call.idempotencyKey,
      },
      actionHash: call.actionHash,
    });
  } catch {
    ctx.logger.error('open write not parked in the ledger', { tool: call.tool.mcpName });
  }
  throw new StepError(
    STEP_ERRORS.outcomeUnknown,
    'tool_outcome_unknown: the outcome of a write could not be established',
  );
}

/** "Not there" from a reconcile read: an error result whose code says the change was not found. */
function saysNotFound(result: JsonObject): boolean {
  const body = JsonObjectSchema.safeParse(result.structuredContent ?? parseJson(textOf(result)));
  return body.success && typeof body.data.code === 'string' && body.data.code.endsWith('NOT_FOUND');
}

/**
 * The reconcile read `beginCall` asked for, once the in-flight window passed: the target's lookup by the
 * key, through the gateway like any read. What it found settles the ledger entry; anything ambiguous leaves
 * it open for the next attempt (or a person), never resends.
 */
async function reconcile(
  ctx: TaskContext,
  call: GovernedCall,
  details: GatewayErrorDetails,
): Promise<boolean> {
  const lookup = details.reconcile ?? call.reconcile;
  const key = call.idempotencyKey;
  if (
    lookup === undefined ||
    key === undefined ||
    call.actionHash === undefined ||
    details.attempt === undefined
  ) {
    return false;
  }
  const readTool = findTool(DEMO_TOOL_CATALOGUE, lookup.tool);
  if (readTool === undefined || isSideEffecting(readTool)) return false;
  const { outcome, latencyMs } = await send(ctx, {
    stepId: call.stepId,
    tool: readTool,
    input: { [lookup.keyArgument]: key },
    lane: 'step',
    timeoutMs: call.timeoutMs,
  });
  const readCall: CallIdentity = {
    stepId: call.stepId,
    ...(call.itemKey === undefined ? {} : { itemKey: call.itemKey }),
    tool: readTool,
    lane: 'step',
  };
  await emit(ctx, [toolCalledEvent(readCall, outcome, latencyMs)]);
  let finding: { kind: 'applied'; resultRef: string } | { kind: 'not_applied' } | undefined;
  if (outcome.kind === 'success') {
    // Stored the way the response interceptor stores a result, so the next attempt's replay can read it.
    const body = JSON.stringify(outcome.result);
    const resultRef = `${payloadObjectPrefix(ctx.identity.tenantId, ctx.identity.environment, ctx.task.runId)}results/${sha256Hex(body)}.json`;
    await ctx.scope.objects.putIfAbsent(resultRef, body);
    finding = { kind: 'applied', resultRef };
  } else if (outcome.kind === 'tool_error' && saysNotFound(outcome.result)) {
    finding = { kind: 'not_applied' };
  }
  if (finding === undefined) return false;
  const settled = await resolveReconcile(ctx.scope.ledger, ctx.deps.clock, {
    key: { tenantId: ctx.identity.tenantId, environment: ctx.identity.environment, idempotencyKey: key },
    actionHash: call.actionHash,
    attempt: details.attempt,
    tool: call.tool,
    finding,
    ...(call.amountMinor === undefined ? {} : { amountMinor: call.amountMinor }),
  });
  ctx.logger.info('write reconciled', {
    tool: call.tool.mcpName,
    finding: finding.kind,
    result: settled.outcome,
  });
  return true;
}

/**
 * After the session of generation `used` was refused (a 409, or the agent host's `policy_session_invalidated`),
 * moves the run to the next generation unless it is at the bound. True when the store now holds a later
 * generation than `used`, moved by this caller or a concurrent one, so the work may go out again on that
 * session. Nothing else carries over or resets: the idempotency key, the action hash and the ledger's durable
 * counters do not depend on the generation. `subject` names the tool or agent, for the log line.
 */
export async function renewPolicySession(ctx: TaskContext, used: number, subject: string): Promise<boolean> {
  if (used >= MAX_POLICY_GENERATION) return false;
  const now = await ctx.scope.steps.advanceGeneration(ctx.task.runId, used);
  ctx.logger.warn('policy session invalidated, continuing on the next one', { subject, from: used, to: now });
  return now > used;
}

/**
 * The step error when a refused policy session cannot be got past: at the bound the step fails for good, since
 * no later attempt may renew; otherwise the renewed session was refused as well, and a later attempt may renew
 * once more.
 */
export function policySessionError(generation: number): StepError {
  return generation >= MAX_POLICY_GENERATION
    ? new StepError(
        STEP_ERRORS.fatal,
        `policy_session_invalidated: the run has renewed its policy session ${MAX_POLICY_GENERATION} times`,
      )
    : new StepError(
        STEP_ERRORS.retryable,
        'policy_session_invalidated: the gateway refused the renewed policy session as well',
      );
}

/**
 * A 409 the call cannot get past: the renewed session was refused as well, or the run is at the bound. A read
 * had no effect and fails, terminally at the bound. A write is an open write, so whatever comes next goes
 * through the ledger; at the bound it is parked for a person at once, since no later attempt can renew.
 */
async function sessionRefused(
  ctx: TaskContext,
  call: GovernedCall,
  write: boolean,
  generation: number,
): Promise<never> {
  const atBound = generation >= MAX_POLICY_GENERATION;
  ctx.logger.error('policy session refused', { tool: call.tool.mcpName, generation, atBound });
  if (write) return openWrite(ctx, atBound ? { ...call, lastAttempt: true } : call);
  throw policySessionError(generation);
}

/**
 * Makes one governed call and maps every answer to a result or to the step error the state machine expects.
 * A denial is a result (the step answers the port `denied`); an open write is never retried here except
 * through the ledger's own reconcile protocol. A 409 renews the policy session once per call; the call that
 * goes out again carries the same idempotency key, so the ledger decides whether it may reach the target.
 */
export async function governedCall(ctx: TaskContext, call: GovernedCall): Promise<GovernedResult> {
  const write = isSideEffecting(call.tool);
  // The step's time bounds the attempt, every pass and the reconcile read included, not each call in it: the
  // task then answers before its state times it out (D-040). A pass with no time left still gets `send`'s
  // shortest call; a write it cuts off is open, which the ledger settles on the next attempt.
  const endsAt = ctx.deps.clock.now().getTime() + call.timeoutMs;
  const remaining = (): GovernedCall => ({ ...call, timeoutMs: endsAt - ctx.deps.clock.now().getTime() });
  let renewed = false;
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    checkDeadline(ctx);
    const reserved = await reserveBudget(ctx, ctx.deps.prices?.toolCallMicroUsd ?? 0);
    const { outcome, latencyMs, generation } = await send(ctx, remaining());
    if (reserved > 0) await ctx.scope.steps.settleBudget(ctx.task.runId, reserved, reserved);
    await emit(ctx, [toolCalledEvent(call, outcome, latencyMs)]);
    switch (outcome.kind) {
      case 'success':
        return {
          kind: 'success',
          output: outcome.output,
          result: outcome.result,
          ...(outcome.ledger === undefined ? {} : { ledger: outcome.ledger }),
        };
      case 'denied':
        return { kind: 'denied', code: outcome.code, reason: outcome.reason };
      case 'refused': {
        if (outcome.code === 'tool_outcome_unknown') {
          throw new StepError(
            STEP_ERRORS.outcomeUnknown,
            'tool_outcome_unknown: the write is parked for a person',
          );
        }
        if (outcome.code === 'reconcile_required' && write) {
          if (outcome.details.reconcile !== undefined && (await reconcile(ctx, remaining(), outcome.details)))
            continue;
          return openWrite(ctx, call);
        }
        throw new PlatformError(outcome.code, `The gateway refused the call (${outcome.details.reason}).`);
      }
      case 'tool_error':
        // A write the ledger closed as a definite failure had no effect and may be retried; any other error
        // result of a write leaves the outcome open.
        if (write && outcome.ledger?.ledgerState !== 'FAILED_DEFINITE') return openWrite(ctx, call);
        throw new PlatformError('tool_failed', 'The tool rejected the call.');
      case 'transport':
        if (outcome.status === SESSION_INVALIDATED) {
          if (!renewed && (await renewPolicySession(ctx, generation, call.tool.mcpName))) {
            renewed = true;
            continue;
          }
          return sessionRefused(ctx, call, write, generation);
        }
        if (outcome.status === 429) throw new PlatformError('rate_limited', 'The gateway is throttling.');
        if (write) return openWrite(ctx, call);
        throw new PlatformError('upstream_timeout', 'The gateway did not answer the read.');
    }
  }
  return openWrite(ctx, call);
}
