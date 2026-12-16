import { DEFAULT_PORT, type JsonObject, STEP_ERRORS } from '@bosun/contracts';
import { StepError, TASK_REPORT_MARGIN_SECONDS } from '@bosun/core';
import { describe, expect, it } from 'vitest';
import { allStates } from '../../../libs/core/test/support/asl-checker.ts';
import { runTask } from '../src/dispatch.ts';
import {
  type AgentRuntime,
  type ExecutorDeps,
  type Gateway,
  type GatewayAnswer,
  type Model,
  ModelCallError,
} from '../src/ports.ts';
import {
  type ExecutorHarness,
  executorHarness,
  itemTask,
  portOf,
  runToForeach,
  signal,
  stepTask,
} from './support/harness.ts';

/**
 * One attempt of a step answers within the step's own time-out (D-040). The compiled state of a step task times
 * out that time plus a report margin after the task started, so an attempt that keeps to the step's time is
 * never cut off by Step Functions, no retry starts beside it, and the error it reports takes the route the state
 * machine has for that error. Every slow fake here takes the whole time it was given, as a target, a model or an
 * agent host that does not answer would.
 */

/** What one attempt answered, a port or a step error, and how long it took by the executor's own clock. */
async function attempt(
  x: ExecutorHarness,
  task: JsonObject,
  deps: ExecutorDeps,
): Promise<{ answer: string; seconds: number }> {
  const started = x.h.clock.now().getTime();
  let answer: string;
  try {
    answer = `port ${portOf(await runTask(deps, task, signal()))}`;
  } catch (error) {
    if (!(error instanceof StepError)) throw error;
    answer = error.name;
  }
  return { answer, seconds: (x.h.clock.now().getTime() - started) / 1000 };
}

/**
 * The step's own time-out, after checking that the compiled state of `state` times out the margin later; the
 * errors the state retries; the state a caught error goes to; and the wait before it retries an open write.
 */
function timing(x: ExecutorHarness, stepId: string, state: string) {
  const states = allStates(x.bundle.stateMachine);
  const step = x.bundle.plan?.steps.find((candidate) => candidate.id === stepId);
  const compiled = states.get(state);
  if (step === undefined || compiled === undefined) throw new Error(`no step ${stepId} or state ${state}`);
  expect(compiled.TimeoutSeconds).toBe(step.timeoutSeconds + TASK_REPORT_MARGIN_SECONDS);
  const rules = (key: 'Retry' | 'Catch') => {
    const list = compiled[key];
    return (Array.isArray(list) ? list : []).flatMap((rule) =>
      typeof rule === 'object' && rule !== null && !Array.isArray(rule) ? [rule] : [],
    );
  };
  const errorsOf = (rule: { ErrorEquals?: unknown }) =>
    Array.isArray(rule.ErrorEquals) ? rule.ErrorEquals : [];
  const pending = rules('Retry').find((rule) => errorsOf(rule).includes(STEP_ERRORS.reconcilePending));
  return {
    stepSeconds: step.timeoutSeconds,
    retried: rules('Retry').flatMap(errorsOf),
    /** The state the first catcher that matches `error` goes to, as Step Functions picks it. */
    caughtTo: (error: string) => {
      const next = rules('Catch').find((rule) => errorsOf(rule).includes(error))?.Next;
      return typeof next === 'string' ? states.get(next) : undefined;
    },
    reconcileAfterSeconds: Number(pending?.IntervalSeconds),
  };
}

/** A gateway whose every call takes the whole time it was given: answered by the target, or never. */
function slowGateway(x: ExecutorHarness, answer: 'from_target' | 'never'): Gateway {
  return {
    async callTool(request) {
      const result: GatewayAnswer =
        answer === 'never' ? { kind: 'transport', timedOut: true } : await x.deps.gateway.callTool(request);
      x.h.clock.advanceSeconds(request.timeoutMs / 1000);
      return result;
    },
  };
}

describe('an attempt answers within its step’s time-out, so its own error takes the route', () => {
  it('a read whose target never answers fails as Bosun.Retryable, which the state retries', async () => {
    const x = executorHarness();
    await runTask(x.deps, stepTask(x, 'extract'), signal());
    const { stepSeconds, retried } = timing(x, 'booking', 'booking');
    const { answer, seconds } = await attempt(x, stepTask(x, 'booking'), {
      ...x.deps,
      gateway: slowGateway(x, 'never'),
    });
    expect(answer).toBe(STEP_ERRORS.retryable);
    expect(seconds).toBeLessThanOrEqual(stepSeconds);
    expect(retried).toContain(STEP_ERRORS.retryable);
  });

  it('a write whose response is lost is reconciled later, and on the last attempt parked for a person', async () => {
    const x = executorHarness();
    const [key = ''] = await runToForeach(x, 'correct-weight');
    const { stepSeconds, retried, caughtTo } = timing(x, 'correct-weight', 'correct-weight.item');
    const slow = { ...x.deps, gateway: slowGateway(x, 'from_target') };

    x.tms.dropNextResponse = 'as_5xx';
    const open = await attempt(x, itemTask(x, 'correct-weight', 0, key), slow);
    expect(open.answer).toBe(STEP_ERRORS.reconcilePending);
    expect(open.seconds).toBeLessThanOrEqual(stepSeconds);
    expect(retried).toContain(STEP_ERRORS.reconcilePending);

    const late = executorHarness();
    const [lateKey = ''] = await runToForeach(late, 'correct-weight');
    late.tms.dropNextResponse = 'as_5xx';
    const parked = await attempt(late, itemTask(late, 'correct-weight', 0, lateKey, { attempt: 3 }), {
      ...late.deps,
      gateway: slowGateway(late, 'from_target'),
    });
    expect(parked.answer).toBe(STEP_ERRORS.outcomeUnknown);
    expect(parked.seconds).toBeLessThanOrEqual(stepSeconds);
    // The state takes it to the park where a person settles the write, not to the run's failure.
    const park = caughtTo(STEP_ERRORS.outcomeUnknown);
    expect(park?.Resource).toBe('arn:aws:states:::lambda:invoke.waitForTaskToken');
    expect(park?.Parameters).toMatchObject({ Payload: { task: 'operator', reason: 'outcome_unknown' } });
  });

  it('the reconcile read and the replay of an open write together keep to the step’s time', async () => {
    const x = executorHarness();
    const [key = ''] = await runToForeach(x, 'correct-weight');
    const { stepSeconds, reconcileAfterSeconds } = timing(x, 'correct-weight', 'correct-weight.item');
    x.tms.dropNextResponse = 'as_5xx';
    expect((await attempt(x, itemTask(x, 'correct-weight', 0, key), x.deps)).answer).toBe(
      STEP_ERRORS.reconcilePending,
    );
    // When the state retries the open write, past the in-flight window, the ledger asks for the lookup; the
    // lookup finds the change, and the call is replayed.
    expect(reconcileAfterSeconds).toBeGreaterThan(0);
    x.h.clock.advanceSeconds(reconcileAfterSeconds);
    const { answer, seconds } = await attempt(x, itemTask(x, 'correct-weight', 0, key, { attempt: 1 }), {
      ...x.deps,
      gateway: slowGateway(x, 'from_target'),
    });
    expect(answer).toBe(`port ${DEFAULT_PORT}`);
    expect(seconds).toBeLessThanOrEqual(stepSeconds);
    expect(x.tms.effects.filter((effect) => effect.startsWith('weight:'))).toHaveLength(1);
  });

  it('an agent step whose model never answers fails as Bosun.Retryable once, not once per model it tries', async () => {
    const x = executorHarness();
    const { stepSeconds, retried } = timing(x, 'extract', 'extract');
    const calls: number[] = [];
    const hung: Model = {
      async converse(request) {
        calls.push(request.timeoutMs);
        x.h.clock.advanceSeconds(request.timeoutMs / 1000);
        throw new ModelCallError('timeout', 'the model did not answer');
      },
    };
    const { answer, seconds } = await attempt(x, stepTask(x, 'extract'), { ...x.deps, model: hung });
    expect(answer).toBe(STEP_ERRORS.retryable);
    expect(seconds).toBeLessThanOrEqual(stepSeconds);
    expect(calls).toHaveLength(1);
    expect(retried).toContain(STEP_ERRORS.retryable);
  });

  it('an agent session whose host never answers fails as Bosun.Retryable within the step’s time', async () => {
    const x = executorHarness();
    for (const id of ['extract', 'booking', 'validate']) await runTask(x.deps, stepTask(x, id), signal());
    const { stepSeconds, retried } = timing(x, 'investigate', 'investigate');
    const hung: AgentRuntime = {
      async invoke(request) {
        x.h.clock.advanceSeconds(request.timeoutMs / 1000);
        return { statusCode: 504, body: '' };
      },
    };
    const { answer, seconds } = await attempt(x, stepTask(x, 'investigate'), {
      ...x.deps,
      agentRuntime: hung,
    });
    expect(answer).toBe(STEP_ERRORS.retryable);
    expect(seconds).toBeLessThanOrEqual(stepSeconds);
    expect(retried).toContain(STEP_ERRORS.retryable);
  });
});
