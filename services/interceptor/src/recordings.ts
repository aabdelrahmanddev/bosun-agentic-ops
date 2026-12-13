import {
  CALL_RECORDING_FAILED_METRIC,
  type RecordedCallAnswer,
  RecordedCallAnswerSchema,
  RecordedCallObjectSchema,
} from '@bosun/contracts';
import { describeError, isoNow } from '@bosun/core';
import type { ResolvedCall } from './call.ts';
import type { Logger } from './logger.ts';
import type { InterceptorDeps, ObjectAccess, TimeLeft } from './ports.ts';

/**
 * Recorded calls for replay (TD-24, §6.6): the tool, lane, input, time and policy session of each call the
 * request interceptor lets through, and the gateway's answer to it. A custom policy is replayed against these
 * before it is confirmed, so the tenant sees which of its own past calls the rule would have changed.
 *
 * Recording is evidence, not a control. Whether a call is allowed has been decided before anything here runs,
 * and nothing here can change that decision or hold the call: every failure is caught and logged with the
 * metric name below, and a write that does not finish within its budget is abandoned the same way. The budget
 * also ends well before the invocation's deadline, so a slow bucket can never turn into the fail-closed answer
 * of `runIntercepted`. The cost of a lost record is a replay that misses one call; the cost of a recording that
 * could block or deny would be an outage of every tool call whenever the bucket is slow. Fail-open is
 * therefore right here, unlike on every check of the decision path (§10.2).
 *
 * What is written never includes a header: no lane token, run context, approval token or credential.
 */

/** The log field that a metric filter counts: one line per record that was not written. */
export const RECORDING_FAILED_METRIC = CALL_RECORDING_FAILED_METRIC;

/** The longest a recording may take; an S3 PutObject normally answers in tens of milliseconds. */
export const RECORDING_BUDGET_MS = 400;

/** Left between the end of a recording's budget and the invocation's deadline. */
export const RECORDING_MARGIN_MS = 250;

type Deps = Pick<InterceptorDeps, 'env' | 'clock' | 'objects' | 'sleep'>;

/** What the gateway's answer says about a call, for its record. */
export type CallAnswer = Pick<RecordedCallAnswer, 'verdict' | 'outcome'>;

/**
 * Runs a write within its budget. The objects are opened with a signal that aborts at the end of the budget,
 * and the wait itself is bounded too, so a store that ignores the signal cannot hold the call either.
 */
async function withinBudget(
  deps: Deps,
  signal: AbortSignal,
  budgetMs: number,
  write: (objects: ObjectAccess) => Promise<void>,
): Promise<'written' | 'timeout'> {
  const budget = new AbortController();
  const stop = () => budget.abort();
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([
      write(deps.objects(budget.signal)).then(() => 'written' as const),
      deps.sleep(budgetMs, budget.signal).then(() => 'timeout' as const),
    ]);
  } finally {
    budget.abort();
    signal.removeEventListener('abort', stop);
  }
}

async function bestEffort(
  deps: Deps,
  logger: Logger,
  signal: AbortSignal,
  timeLeft: TimeLeft,
  record: 'call' | 'answer',
  write: (objects: ObjectAccess) => Promise<void>,
): Promise<void> {
  const budgetMs = Math.min(RECORDING_BUDGET_MS, timeLeft() - RECORDING_MARGIN_MS);
  if (budgetMs <= 0) {
    logger.warn('call not recorded', { metric: RECORDING_FAILED_METRIC, record, reason: 'no_time' });
    return;
  }
  try {
    const outcome = await withinBudget(deps, signal, budgetMs, write);
    if (outcome === 'timeout') {
      logger.warn('call not recorded', { metric: RECORDING_FAILED_METRIC, record, reason: 'timeout' });
    }
  } catch (error) {
    logger.warn('call not recorded', {
      metric: RECORDING_FAILED_METRIC,
      record,
      reason: 'error',
      error: describeError(error).slice(0, 200),
    });
  }
}

/** Records a call as it goes on. Create-only: a retried request, or the other interceptor, finds it written. */
export async function recordCall(
  deps: Deps,
  logger: Logger,
  signal: AbortSignal,
  timeLeft: TimeLeft,
  call: ResolvedCall,
  recordedBy: 'request_interceptor' | 'response_interceptor',
): Promise<void> {
  await bestEffort(deps, logger, signal, timeLeft, 'call', async (objects) => {
    const record = RecordedCallObjectSchema.parse({
      version: 1,
      tenantId: deps.env.BOSUN_TENANT_ID,
      environment: deps.env.BOSUN_ENVIRONMENT,
      runId: call.claims.run,
      stepId: call.claims.step,
      requestTag: call.claimTag,
      policySessionId: call.policySessionId,
      tool: call.tool.mcpName,
      lane: call.lane,
      input: call.input,
      at: isoNow(deps.clock),
      recordedBy,
    });
    await objects.putCall(record);
  });
}

/** Records the gateway's answer to a call. */
export async function recordAnswer(
  deps: Deps,
  logger: Logger,
  signal: AbortSignal,
  timeLeft: TimeLeft,
  call: ResolvedCall,
  answer: CallAnswer,
): Promise<void> {
  await bestEffort(deps, logger, signal, timeLeft, 'answer', async (objects) => {
    const record = RecordedCallAnswerSchema.parse({
      version: 1,
      runId: call.claims.run,
      requestTag: call.claimTag,
      verdict: answer.verdict,
      outcome: answer.outcome,
      answeredAt: isoNow(deps.clock),
    });
    await objects.putCallAnswer(record);
  });
}

/**
 * The response interceptor's records of an exchange: the gateway's answer, and the call itself in case the
 * request interceptor never saw it (if the policy engine runs first and refuses, the request interceptor is not
 * called; their order is not documented). The call record is create-only, so where the request interceptor
 * wrote it first this write is a no-op. Both run together, beside the ledger work, never before it.
 */
export async function recordExchange(
  deps: Deps,
  logger: Logger,
  signal: AbortSignal,
  timeLeft: TimeLeft,
  call: ResolvedCall,
  answer: CallAnswer,
): Promise<void> {
  await Promise.all([
    recordCall(deps, logger, signal, timeLeft, call, 'response_interceptor'),
    recordAnswer(deps, logger, signal, timeLeft, call, answer),
  ]);
}
