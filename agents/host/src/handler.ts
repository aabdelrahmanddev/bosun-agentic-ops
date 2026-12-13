import {
  type ErrorBody,
  type ErrorCode,
  GATEWAY_HEADERS,
  type ModelProfileMap,
  modelProfileArn,
  PlatformError,
  policySessionId,
  type ReleaseBundle,
  type RunContextClaims,
  type VersionedRef,
} from '@bosun/contracts';
import { type Clock, type Sleep, type Verifier, verifyRunContext, withTimeout } from '@bosun/core';
import type { FetchLike } from '@modelcontextprotocol/client';
import type { Model, Tool } from '@strands-agents/sdk';
import type { ContextGraph } from './adapters/context-mcp.ts';
import { type AgentRunOutcome, POLICY_SESSION_INVALIDATED, runAgent } from './agent-run.ts';
import type { BundleStore } from './bundle-store.ts';
import type { HostConfig } from './config.ts';
import { isPolicySessionInvalidated, openGatewaySession, type ToolSession } from './gateway.ts';
import {
  AGENT_INVOCATION_VERSION,
  type AgentInvocation,
  AgentInvocationSchema,
  type HostInvocationResult,
  HostInvocationResultSchema,
} from './invocation.ts';
import { LaneTokenLifetimeError, type LaneTokenProvider } from './lane-token.ts';
import { errorName, type Logger } from './logger.ts';
import type { ModelRetrySettings } from './model.ts';
import { inSpan, type ParsedTraceparent, parentContext, traceparentOf } from './tracing.ts';

/**
 * A model to build: the id it is known, priced, recorded and traced by, and the tenant environment's
 * application inference profile that Bedrock is called through, so that Bedrock attributes the usage (§5.3).
 */
export interface ModelTarget {
  readonly modelId: string;
  readonly profileArn: string;
}

/** Everything an invocation needs from outside. `main.ts` wires AWS; tests wire fakes. */
export interface HostDeps {
  readonly config: HostConfig;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly sleep: Sleep;
  readonly verifier: Verifier;
  readonly bundles: BundleStore;
  readonly laneTokens: LaneTokenProvider;
  /** The fetch of the gateway's MCP transport. The global fetch when absent. */
  readonly gatewayFetch?: FetchLike;
  readonly createModel: (target: ModelTarget) => Model;
  /** Absent when no context MCP endpoint is configured: the host then runs on the context pack alone. */
  readonly contextGraph: ContextGraph | undefined;
  readonly agentContextArn: (signal: AbortSignal) => Promise<string | undefined>;
  readonly modelRetry: ModelRetrySettings;
  /** Upper bound of one invocation, whatever the run context allows. */
  readonly maxInvocationMs: number;
}

export interface InvocationHeaders {
  readonly traceparent: ParsedTraceparent | undefined;
  /** `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id`, for log lines only. */
  readonly sessionId: string | undefined;
}

export type InvocationResponse =
  | { readonly status: 200; readonly body: HostInvocationResult }
  | { readonly status: number; readonly body: ErrorBody };

const SESSION_OPEN_TIMEOUT_MS = 15_000;

function refusal(status: number, code: ErrorCode, message: string, traceId?: string): InvocationResponse {
  return { status, body: new PlatformError(code, message).toBody(traceId) };
}

/**
 * Handles one `POST /invocations`. The order is the security argument: the body is parsed, then the run
 * context is verified, and only a verified context leads to any read, any token or any model call.
 */
export async function handleInvocation(
  deps: HostDeps,
  rawBody: unknown,
  headers: InvocationHeaders,
  callerSignal: AbortSignal,
): Promise<InvocationResponse> {
  const parsed = AgentInvocationSchema.safeParse(rawBody);
  if (!parsed.success) return refusal(400, 'validation', 'The invocation body does not match its schema.');
  const request = parsed.data;
  const traceId = headers.traceparent?.traceId ?? request.traceId;

  const verification = await verifyRunContext(
    deps.verifier,
    deps.clock,
    request.runContext,
    {
      issuer: deps.config.TOKEN_ISSUER,
      tenantId: deps.config.BOSUN_TENANT_ID,
      environment: deps.config.BOSUN_ENVIRONMENT,
    },
    callerSignal,
  );
  if (!verification.ok) {
    deps.logger.warn('run context refused', {
      reason: verification.reason,
      traceId,
      sessionId: headers.sessionId,
    });
    return {
      status: 403,
      body: new PlatformError('forbidden', 'The run context was refused.', {
        details: { reason: verification.reason },
      }).toBody(traceId),
    };
  }
  const claims = verification.claims;
  // The interceptor takes the lane of every call from this claim, so a context signed for the `step` or the
  // `approved` lane must never drive an agent session. Absent is refused too, as the interceptor refuses it.
  if (claims.lane !== 'agent') {
    deps.logger.warn('run context refused', { reason: 'wrong_lane', traceId, sessionId: headers.sessionId });
    return {
      status: 403,
      body: new PlatformError('forbidden', 'The run context was refused.', {
        details: { reason: 'wrong_lane' },
      }).toBody(traceId),
    };
  }
  // The body may not steer the host to another step or bundle than the one the executor signed for.
  if (request.stepId !== claims.step || request.bundleHash !== claims.bundle) {
    deps.logger.warn('invocation does not match its run context', { traceId, runId: claims.run });
    return refusal(403, 'forbidden', 'The step or bundle does not match the run context.', traceId);
  }

  const logger = deps.logger.child({
    runId: claims.run,
    traceId,
    stepId: claims.step,
    agent: request.agent,
    sessionId: headers.sessionId,
  });
  return inSpan(
    'bosun.agent.invocation',
    parentContext(headers.traceparent),
    {
      'bosun.tenant': claims.tid,
      'bosun.environment': claims.env,
      'bosun.workflow_version': claims.wfv,
      'bosun.run': claims.run,
      'bosun.step': claims.step,
      'bosun.agent': request.agent,
      'bosun.persona': claims.obo,
    },
    async (span) => {
      const controller = new AbortController();
      const forward = (): void => controller.abort(callerSignal.reason);
      callerSignal.addEventListener('abort', forward, { once: true });
      // The run context stops working at its expiry and the run at its deadline; the step ends before either.
      const now = deps.clock.now().getTime();
      const budgetMs = Math.max(
        0,
        Math.min(Math.min(claims.exp, claims.deadline) * 1000 - now, deps.maxInvocationMs),
      );
      const timer = setTimeout(() => controller.abort(new Error('deadline')), budgetMs);
      try {
        return await invoke(
          deps,
          request,
          claims,
          logger,
          { signal: controller.signal, endsAt: now + budgetMs },
          traceparentOf(span),
          traceId,
        );
      } finally {
        clearTimeout(timer);
        callerSignal.removeEventListener('abort', forward);
      }
    },
  );
}

/** The invocation's bound: its signal, and the time (epoch ms, on `deps.clock`) at which that signal aborts. */
interface InvocationBound {
  readonly signal: AbortSignal;
  readonly endsAt: number;
}

async function invoke(
  deps: HostDeps,
  request: AgentInvocation,
  claims: RunContextClaims,
  logger: Logger,
  invocation: InvocationBound,
  traceparent: string | undefined,
  traceId: string,
): Promise<InvocationResponse> {
  const { signal } = invocation;
  const startedAt = deps.clock.now().getTime();
  let bundle: ReleaseBundle;
  try {
    bundle = await deps.bundles.load(deps.config.BOSUN_TENANT_ID, claims.bundle, signal);
  } catch (error) {
    logger.error('release bundle could not be loaded', { error: errorName(error) });
    return refusal(500, 'internal', 'The release bundle could not be loaded.', traceId);
  }

  const bound = bindAgent(bundle, claims, request.agent);
  if (!bound.ok) {
    logger.warn('agent is not the agent of the signed step', { reason: bound.reason });
    return refusal(403, 'forbidden', 'The agent is not the agent of the signed step.', traceId);
  }
  const { config, timeoutSeconds } = bound;
  const stepSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutSeconds * 1000)]);
  // The session ends at the first of the invocation's bound and the step's time-out. Its headers, the lane
  // token among them, are fixed for its whole life, so the token must stay valid until then.
  const sessionEndsAt = Math.min(invocation.endsAt, deps.clock.now().getTime() + timeoutSeconds * 1000);

  const sessions: ToolSession[] = [];
  const result = (
    outcome: Pick<AgentRunOutcome, 'stopReason' | 'output' | 'error'> & Partial<AgentRunOutcome>,
  ) => finish(logger, deps.clock, startedAt, traceId, outcome);

  // Every model of the agent goes through its profile. One without a profile is a deployment fault: nothing is
  // called, not the gateway and not a model.
  const models = modelTargets(deps.config.MODEL_PROFILES, config);
  if (!models.ok) {
    logger.error('no application inference profile is deployed for a model of the agent', {
      modelId: models.missing,
    });
    return result({
      stopReason: 'error',
      error: { code: 'internal', message: 'No model profile is deployed for a model of the agent.' },
    });
  }
  try {
    const signedTools = new Set<string>(claims.tools);
    const allowed = config.tools.filter((tool) => signedTools.has(tool));
    let gatewayTools: readonly Tool[] = [];
    if (allowed.length > 0) {
      try {
        const session = await withTimeout(
          async (openSignal) =>
            openGatewaySession({
              url: deps.config.GATEWAY_URL,
              laneToken: await deps.laneTokens.token(openSignal, sessionEndsAt),
              headers: {
                [GATEWAY_HEADERS.runContext]: request.runContext,
                [GATEWAY_HEADERS.stepId]: claims.step,
                [GATEWAY_HEADERS.policySessionId]: policySessionId(claims.run, claims.gen),
                ...(traceparent === undefined ? {} : { traceparent }),
              },
              allowed,
              ...(deps.gatewayFetch === undefined ? {} : { fetch: deps.gatewayFetch }),
              signal: openSignal,
            }),
          {
            timeoutMs: SESSION_OPEN_TIMEOUT_MS,
            sleep: deps.sleep,
            signal: stepSignal,
            what: 'The gateway session',
          },
        );
        sessions.push(session);
        gatewayTools = session.tools;
      } catch (error) {
        if (error instanceof LaneTokenLifetimeError) {
          // Not an outage: every retry would get a token as short-lived, so the step fails instead of retrying.
          logger.error('lane token would expire before the session ends', {
            lifetimeSeconds: error.lifetimeSeconds,
            neededSeconds: error.neededSeconds,
          });
          return result({
            stopReason: 'error',
            error: { code: 'internal', message: 'The lane token would expire before the step ends.' },
          });
        }
        if (isPolicySessionInvalidated(error)) {
          // Refused before any model call: the executor renews the session and invokes the host again.
          logger.warn('gateway refused the policy session while the session opened');
          return result({ stopReason: 'error', error: POLICY_SESSION_INVALIDATED });
        }
        logger.error('gateway session could not be opened', { error: errorName(error) });
        return result({
          stopReason: 'error',
          error: { code: 'upstream_timeout', message: 'The gateway could not be reached.' },
        });
      }
    }

    let contextTools: readonly Tool[] = [];
    if (config.liveContext !== 'none') {
      const context = await openContext(deps, claims, logger, stepSignal);
      if (context !== undefined) {
        sessions.push(context);
        contextTools = context.tools;
      } else if (config.liveContext === 'required') {
        return result({
          stopReason: 'error',
          error: { code: 'upstream_timeout', message: 'Live context is required and unavailable.' },
        });
      } else {
        // Degraded mode (§6.7): the agent runs on its compiled context pack, and the trace says so.
        logger.warn('live context unavailable; running on the context pack', { liveContext: 'unavailable' });
      }
    }

    const outcome = await runAgent({
      config,
      claims,
      input: request.input,
      gatewayTools,
      contextTools,
      primaryModel: deps.createModel(models.primary),
      fallbackModel: models.fallback === undefined ? undefined : deps.createModel(models.fallback),
      modelRetry: deps.modelRetry,
      clock: deps.clock,
      logger,
      signal: stepSignal,
      traceAttributes: {
        'bosun.tenant': claims.tid,
        'bosun.environment': claims.env,
        'bosun.workflow_version': claims.wfv,
        'bosun.run': claims.run,
        'bosun.step': claims.step,
        'bosun.agent': config.ref,
        'bosun.model': config.modelId,
        'bosun.persona': claims.obo,
      },
    });
    return result(outcome);
  } finally {
    await Promise.all(sessions.map((session) => session.close().catch(() => undefined)));
  }
}

type ModelTargets =
  | { readonly ok: true; readonly primary: ModelTarget; readonly fallback: ModelTarget | undefined }
  | { readonly ok: false; readonly missing: string };

/** The agent's models with their profiles, or the first model the map has no profile for. */
function modelTargets(profiles: ModelProfileMap, config: ReleaseBundle['agents'][number]): ModelTargets {
  // A fallback equal to the primary is no fallback: a switch to it would meet the same outage.
  const fallbackId =
    config.fallbackModelId === undefined || config.fallbackModelId === config.modelId
      ? undefined
      : config.fallbackModelId;
  const primaryArn = modelProfileArn(profiles, config.modelId);
  if (primaryArn === undefined) return { ok: false, missing: config.modelId };
  if (fallbackId === undefined) {
    return { ok: true, primary: { modelId: config.modelId, profileArn: primaryArn }, fallback: undefined };
  }
  const fallbackArn = modelProfileArn(profiles, fallbackId);
  if (fallbackArn === undefined) return { ok: false, missing: fallbackId };
  return {
    ok: true,
    primary: { modelId: config.modelId, profileArn: primaryArn },
    fallback: { modelId: fallbackId, profileArn: fallbackArn },
  };
}

type Binding =
  | { readonly ok: true; readonly config: ReleaseBundle['agents'][number]; readonly timeoutSeconds: number }
  | { readonly ok: false; readonly reason: string };

/** The agent comes from the signed step of the bundle's plan; the body only names it, and must name it right. */
function bindAgent(bundle: ReleaseBundle, claims: RunContextClaims, agent: VersionedRef): Binding {
  const step = bundle.plan?.steps.find((candidate) => candidate.id === claims.step);
  if (step === undefined) return { ok: false, reason: 'step_not_in_plan' };
  if (step.kind !== 'agent' || step.mode !== 'session') return { ok: false, reason: 'not_a_session_step' };
  if (step.agent !== agent) return { ok: false, reason: 'agent_mismatch' };
  const config = bundle.agents.find((candidate) => candidate.ref === agent);
  if (config === undefined) return { ok: false, reason: 'agent_not_in_bundle' };
  return { ok: true, config, timeoutSeconds: step.timeoutSeconds };
}

async function openContext(
  deps: HostDeps,
  claims: RunContextClaims,
  logger: Logger,
  signal: AbortSignal,
): Promise<ToolSession | undefined> {
  const graph = deps.contextGraph;
  if (graph === undefined) return undefined;
  try {
    const arn = await deps.agentContextArn(signal);
    if (arn === undefined) return undefined;
    const session = await withTimeout(
      (openSignal) =>
        graph.open({ agentContextArn: arn, persona: claims.obo, runId: claims.run, signal: openSignal }),
      { timeoutMs: SESSION_OPEN_TIMEOUT_MS, sleep: deps.sleep, signal, what: 'The context session' },
    );
    if (session.tools.length === 0) {
      await session.close().catch(() => undefined);
      logger.warn('context graph lists none of the context tools');
      return undefined;
    }
    return session;
  } catch (error) {
    logger.warn('context graph could not be reached', { error: errorName(error) });
    return undefined;
  }
}

function finish(
  logger: Logger,
  clock: Clock,
  startedAt: number,
  traceId: string,
  outcome: Pick<AgentRunOutcome, 'stopReason' | 'output' | 'error'> & Partial<AgentRunOutcome>,
): InvocationResponse {
  const candidate = {
    v: AGENT_INVOCATION_VERSION,
    ...(outcome.output === undefined ? {} : { output: outcome.output }),
    stopReason: outcome.stopReason,
    usage: outcome.usage ?? [],
    toolCalls: outcome.toolCalls ?? [],
    contextRefs: outcome.contextRefs ?? [],
    ...(outcome.error === undefined ? {} : { error: outcome.error }),
  };
  // The response is checked like any other boundary: a host bug must not reach the executor as data.
  const checked = HostInvocationResultSchema.safeParse(candidate);
  if (!checked.success) {
    logger.error('invocation result failed its schema');
    return refusal(500, 'internal', 'The agent host produced an invalid result.', traceId);
  }
  logger.info('invocation finished', {
    stopReason: outcome.stopReason,
    errorCode: outcome.error?.code,
    turns: outcome.guardUsage?.turns,
    tokens: outcome.guardUsage?.tokens,
    toolCalls: outcome.guardUsage?.toolCalls,
    contextQueries: outcome.contextRefs?.length,
    repairAttempted: outcome.repairAttempted,
    fallbackUsed: outcome.fallbackUsed,
    durationMs: clock.now().getTime() - startedAt,
  });
  return { status: 200, body: checked.data };
}
