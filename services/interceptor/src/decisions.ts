import {
  type Lane,
  type McpToolName,
  PolicyDecisionRecordSchema,
  policySessionId,
  type RunContextClaims,
} from '@bosun/contracts';
import { describeError, isoNow, sha256Hex } from '@bosun/core';
import type { Logger } from './logger.ts';
import type { InterceptorDeps, ObjectAccess } from './ports.ts';

/**
 * Decision records (§9.4): one per call that an enforcement point allowed or refused, written under the run's
 * payload prefix for the run projector to join with the `tool.called` event. The record id is derived from
 * the request, so a retried interceptor writes the same object again, which the create-only put ignores.
 *
 * Writing one is best effort: the decision itself has already been taken, and a refusal stays a refusal
 * whether or not its record could be stored. A failure is logged.
 */
export async function recordDecision(
  deps: Pick<InterceptorDeps, 'env' | 'clock'>,
  objects: ObjectAccess,
  logger: Logger,
  decision: {
    readonly requestTag: string;
    readonly claims: RunContextClaims;
    readonly lane: Lane;
    readonly tool: McpToolName;
    readonly effect: 'allow' | 'deny';
    readonly source: 'policy_engine' | 'interceptor';
    readonly reason?: string;
  },
): Promise<void> {
  const { claims } = decision;
  try {
    const record = PolicyDecisionRecordSchema.parse({
      decisionId: `dec_${sha256Hex(`${decision.requestTag}\n${decision.source}`).slice(0, 40)}`,
      tenantId: deps.env.BOSUN_TENANT_ID,
      environment: deps.env.BOSUN_ENVIRONMENT,
      runId: claims.run,
      stepId: claims.step,
      tool: decision.tool,
      lane: decision.lane,
      effect: decision.effect,
      source: decision.source,
      policyIds: [],
      ...(decision.reason === undefined ? {} : { reason: decision.reason }),
      sessionId: policySessionId(claims.run, claims.gen),
      decidedAt: isoNow(deps.clock),
    });
    await objects.putDecision(record);
  } catch (error) {
    logger.warn('decision record not stored', { error: describeError(error).slice(0, 200) });
  }
}
