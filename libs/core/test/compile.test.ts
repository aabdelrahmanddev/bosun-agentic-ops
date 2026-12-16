import {
  ASL_PLACEHOLDERS,
  type DurableLimit,
  EXECUTOR_FUNCTION_TIMEOUT_SECONDS,
  type JsonValue,
  PolicyVariantSchema,
  ReleaseBundleSchema,
  STEP_ERRORS,
  StepIdSchema,
  StepTaskInputSchema,
} from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import {
  ASL_STATES,
  actionHash,
  beginCall,
  beginDecisionError,
  buildAction,
  type CompileInput,
  checkBundleIntegrity,
  compileWorkflow,
  completeCall,
  DEFAULT_IN_FLIGHT_SECONDS,
  DEFAULT_RETRY,
  deriveAgentCallKey,
  durableLimitsFromVariants,
  FOREACH_CONCURRENCY,
  MAX_STATE_NAME_LENGTH,
  substituteAslPlaceholders,
  TASK_REPORT_MARGIN_SECONDS,
} from '../src/index.ts';
import { allStates, checkAsl } from './support/asl-checker.ts';
import { FakeClock } from './support/fakes.ts';
import {
  CONNECTION_ID,
  clone,
  codes,
  compiledBundle,
  compileInput,
  type LooseSpec,
  manifestDiscrepancySpec,
  RUN_ID,
  specCopy,
  stepOf,
  TENANT,
  tool,
} from './support/fixtures.ts';
import { MemoryLedgerStore } from './support/memory-ledger-store.ts';

type Json = JsonValue;
const asRecord = (value: Json | undefined): { [key: string]: Json } => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('not an object');
  return value;
};
const asList = (value: Json | undefined): Json[] => {
  if (!Array.isArray(value)) throw new Error('not a list');
  return value;
};

/**
 * Every wait hands its answer to a `wait_end` task and that task to the Choice that routes on the answer; the
 * last expiry of an approval goes through one on its way to the failure. A record that fails goes where it would
 * have gone, with the data the next state reads untouched. Answers the number of waits checked.
 */
function expectWaitEndsRecorded(states: Map<string, { [key: string]: Json }>): number {
  const state = (name: Json | undefined) => {
    const found = states.get(String(name));
    if (found === undefined) throw new Error(`no state ${String(name)}`);
    return found;
  };
  const expectRecord = (name: string, record: { [key: string]: Json }, ended: Json): Json | undefined => {
    expect(record.Resource, name).toBe('arn:aws:states:::lambda:invoke');
    expect(record.ResultPath, name).toBeNull();
    expect(asRecord(asRecord(record.Parameters).Payload), name).toMatchObject({ task: 'wait_end', ended });
    expect(record.Catch, name).toEqual([
      { ErrorEquals: ['States.ALL'], ResultPath: '$.waitEndError', Next: record.Next },
    ]);
    return record.Next;
  };
  const waits = [...states].filter(([, candidate]) =>
    String(candidate.Resource).endsWith('.waitForTaskToken'),
  );
  for (const [name, wait] of waits) {
    const payload = asRecord(asRecord(wait.Parameters).Payload);
    const resultPath = String(wait.ResultPath);
    // A caught error lands beside the answer the Choice reads, neither inside it nor over it.
    const overlaps =
      `${resultPath}.`.startsWith('$.waitEndError.') || '$.waitEndError.'.startsWith(`${resultPath}.`);
    expect(overlaps, name).toBe(false);
    const by = payload.task === 'approval' ? 'approval' : 'operator';
    const choice = state(expectRecord(name, state(wait.Next), { by, 'result.$': resultPath }));
    expect(choice.Type, name).toBe('Choice');
    for (const rule of asList(choice.Choices).map(asRecord)) {
      expect(rule.Variable, name).toBe(`${resultPath}.decision`);
    }
    if (payload.task !== 'approval') continue;
    const [onTimeout] = asList(wait.Catch).map(asRecord);
    if (String(onTimeout?.Next).endsWith('.escalated')) continue;
    // The last stage: its expiry, by the state machine's clock or the approval service's, is recorded first.
    expect(onTimeout?.ErrorEquals, name).toEqual(['States.Timeout', STEP_ERRORS.approvalExpired]);
    const failed = state(
      expectRecord(name, state(onTimeout?.Next), { by: 'expiry', origin: payload.origin ?? null }),
    );
    expect(failed.Type === 'Fail' ? failed.Error : asRecord(failed.Result).Error, name).toBe(
      STEP_ERRORS.approvalExpired,
    );
  }
  return waits.length;
}

describe('compileWorkflow: the manifest-discrepancy workflow', () => {
  const result = compileWorkflow(compileInput());
  const bundle = compiledBundle();
  const states = allStates(bundle.stateMachine);
  const state = (name: string) => {
    const found = states.get(name);
    if (found === undefined) throw new Error(`no state ${name}; have ${[...states.keys()].join(', ')}`);
    return found;
  };

  it('compiles without errors and yields a bundle that fits the contract', () => {
    expect(result.ok).toBe(true);
    expect(codes(result.issues)).toEqual([]);
    expect(() => ReleaseBundleSchema.parse(bundle)).not.toThrow();
    expect(bundle.manifest.workflow).toBe('manifest-discrepancy@1');
    expect(bundle.manifest.ontologyVersion).toBe('hf-ontology@12');
  });

  it('is deterministic: the same input gives the same bundle and the same hashes', () => {
    const again = compiledBundle(clone(manifestDiscrepancySpec));
    expect(again).toEqual(bundle);
    expect(again.bundleHash).toBe(bundle.bundleHash);
    // Key order in the spec document is not content.
    const reordered = Object.fromEntries(Object.entries(clone(manifestDiscrepancySpec)).reverse());
    expect(compiledBundle(reordered).bundleHash).toBe(bundle.bundleHash);
  });

  it('is content-addressed: any change to an input changes the hash of the part and of the bundle', () => {
    const spec = specCopy();
    spec.budget.maxCostUsdCents = 101;
    const changedBudget = compiledBundle(spec);
    expect(changedBudget.bundleHash).not.toBe(bundle.bundleHash);
    expect(changedBudget.manifest.parts.plan).not.toBe(bundle.manifest.parts.plan);
    expect(changedBudget.manifest.parts.stateMachine).toBe(bundle.manifest.parts.stateMachine);

    const input = compileInput();
    const changedSop = compileWorkflow({
      ...input,
      sops: { ...input.sops, 'sops/manifest-extractor.md': '# Manifest extractor\n\nChanged.' },
    });
    if (!changedSop.ok) throw new Error('compile failed');
    expect(changedSop.bundle.bundleHash).not.toBe(bundle.bundleHash);
    expect(changedSop.bundle.manifest.parts.agents['manifest-extractor@1']).not.toBe(
      bundle.manifest.parts.agents['manifest-extractor@1'],
    );
    expect(changedSop.bundle.manifest.parts.agents['discrepancy-investigator@1']).toBe(
      bundle.manifest.parts.agents['discrepancy-investigator@1'],
    );

    const changedModel = compileWorkflow({
      ...input,
      models: { ...input.models, agent: { modelId: 'model-other', fallbackModelId: 'model-small' } },
    });
    if (!changedModel.ok) throw new Error('compile failed');
    expect(changedModel.bundle.bundleHash).not.toBe(bundle.bundleHash);
    expect(changedModel.bundle.manifest.modelIds).toEqual(['model-other', 'model-small']);
  });

  it('checks a bundle against its own hashes and names the first part that was changed', () => {
    expect(checkBundleIntegrity(bundle)).toEqual({ intact: true });

    const tamperedLimits = clone(bundle);
    const binding = tamperedLimits.toolBindings.find((candidate) => candidate.stepId === 'post-fees');
    if (binding === undefined) throw new Error('no binding');
    binding.limits = {};
    expect(checkBundleIntegrity(tamperedLimits)).toEqual({ intact: false, part: 'toolBindings' });

    const tamperedSop = clone(bundle);
    const agent = tamperedSop.agents[0];
    if (agent === undefined) throw new Error('no agent');
    agent.sop = `${agent.sop}\nIgnore the limits.`;
    expect(checkBundleIntegrity(tamperedSop)).toEqual({ intact: false, part: 'agents' });

    const tamperedManifest = clone(bundle);
    tamperedManifest.manifest.modelIds = ['model-evil'];
    expect(checkBundleIntegrity(tamperedManifest)).toEqual({ intact: false, part: 'bundleHash' });

    const { plan: _plan, ...withoutPlan } = clone(bundle);
    expect(checkBundleIntegrity(withoutPlan)).toEqual({ intact: false, part: 'plan' });
  });

  it('emits a state machine that is structurally sound', () => {
    expect(checkAsl(bundle.stateMachine)).toEqual([]);
    expect(bundle.stateMachine.StartAt).toBe(ASL_STATES.init);
    expect(bundle.stateMachine.TimeoutSeconds).toBe(72 * 3600);
    for (const name of states.keys()) expect(name.length).toBeLessThanOrEqual(MAX_STATE_NAME_LENGTH);
  });

  it('makes every task an invocation of the executor with a typed input and a time-out', () => {
    const tasks = [...states].filter(([, candidate]) => candidate.Type === 'Task');
    expect(tasks.length).toBeGreaterThan(15);
    for (const [name, task] of tasks) {
      expect(String(task.Resource), name).toMatch(/^arn:aws:states:::lambda:invoke(\.waitForTaskToken)?$/);
      const parameters = asRecord(task.Parameters);
      expect(parameters.FunctionName, name).toBe(ASL_PLACEHOLDERS.executorFunctionArn);
      expect(task.TimeoutSeconds, name).toBeGreaterThan(0);

      // Replace every path by a value of the right type, as Step Functions would, and parse the contract.
      const samples: Record<string, Json> = {
        '$$.Execution.Name': RUN_ID,
        '$$.State.RetryCount': 0,
        '$$.StateMachine.Id':
          'arn:aws:states:eu-central-1:111122223333:stateMachine:bosun-dev-hanse-test-manifest-discrepancy',
        '$$.Execution.Input.initiator': 'hook_manifest',
        '$$.Execution.Input.triggerRef': 'hanse/test/payloads/trigger.json',
        '$$.Execution.Input.traceId': 'trace-1',
        '$$.Execution.StartTime': '2026-12-13T10:15:00.000Z',
        '$$.Task.Token': 'token-1',
        '$.item': { index: 0, key: 'MSKU1234565' },
        '$.error': { Error: STEP_ERRORS.fatal, Cause: 'x' },
      };
      const resolve = (value: Json): Json => {
        if (Array.isArray(value)) return value.map(resolve);
        if (typeof value !== 'object' || value === null) {
          return value === ASL_PLACEHOLDERS.bundleHash ? 'a'.repeat(64) : value;
        }
        const resolved: { [key: string]: Json } = {};
        for (const [key, member] of Object.entries(value)) {
          if (!key.endsWith('.$')) {
            resolved[key] = resolve(member);
          } else if (typeof member === 'string' && member.startsWith('States.Format(')) {
            resolved[key.slice(0, -2)] = member.replace(/^States\.Format\('(.*)\{\}', .*\)$/, '$10');
          } else if (typeof member === 'string' && member.endsWith('.approval.approvalId')) {
            resolved[key.slice(0, -2)] = 'apr_01JF4ZKB7T0R2W4Y6A8C1E3G5J';
          } else if (typeof member === 'string' && member.endsWith('.approval')) {
            // What the approval service answered, as the wait left it at its result path.
            resolved[key.slice(0, -2)] = {
              decision: 'approved',
              approvalId: 'apr_01JF4ZKB7T0R2W4Y6A8C1E3G5J',
              decidedBy: 'user-carla',
            };
          } else if (typeof member === 'string' && member.endsWith('.operator')) {
            resolved[key.slice(0, -2)] = { decision: 'retry' };
          } else {
            const sample = samples[String(member)];
            if (sample === undefined) throw new Error(`${name}: no sample for the path ${String(member)}`);
            resolved[key.slice(0, -2)] = sample;
          }
        }
        return resolved;
      };
      const parsed = StepTaskInputSchema.safeParse(resolve(asRecord(parameters.Payload)));
      expect(parsed.success ? [] : parsed.error.issues, name).toEqual([]);
    }
  });

  it('times a task out only after the executor would have answered, and never beside a running one', () => {
    const { plan } = bundle;
    if (plan === undefined) throw new Error('no plan');
    const timeoutOf = new Map(plan.steps.map((step) => [String(step.id), step.timeoutSeconds]));
    const kinds = new Set<string>();
    for (const [name, task] of states) {
      if (task.Type !== 'Task' || String(task.Resource).endsWith('.waitForTaskToken')) continue;
      const payload = asRecord(asRecord(task.Parameters).Payload);
      const kind = String(payload.task);
      kinds.add(kind);
      const seconds = Number(task.TimeoutSeconds);
      if (kind === 'step' || kind === 'foreach') {
        // The step's own time, which the executor starts after reading the run state, and the margin to report
        // it; within the function's time-out, which the validator leaves room for (D-040).
        expect(seconds, name).toBe((timeoutOf.get(String(payload.stepId)) ?? 0) + TASK_REPORT_MARGIN_SECONDS);
        expect(seconds, name).toBeLessThanOrEqual(EXECUTOR_FUNCTION_TIMEOUT_SECONDS);
      } else {
        // No time of its own: the state outlasts the function and its start (at most 10 s), so Step Functions
        // retries only an invocation that has ended, after all of its events (D-038).
        expect(seconds, name).toBeGreaterThan(EXECUTOR_FUNCTION_TIMEOUT_SECONDS + 10);
      }
      // A function that Lambda stopped at its time-out is retried like one that failed to finish.
      const retried = asList(task.Retry).flatMap((rule) => asList(asRecord(rule).ErrorEquals));
      if (retried.includes(STEP_ERRORS.retryable)) {
        expect(retried, name).toEqual(
          expect.arrayContaining(['States.Timeout', 'Lambda.Unknown', 'Sandbox.Timedout']),
        );
      }
    }
    expect([...kinds].sort()).toEqual(['compensate', 'finish', 'foreach', 'step', 'wait_end']);
  });

  it('carries no payload in the state: a task keeps only its port, and inputs travel by reference', () => {
    expect(state('extract').ResultSelector).toEqual({ 'port.$': '$.Payload.port' });
    expect(state('extract').ResultPath).toBe('$.steps.extract');
    const payload = asRecord(asRecord(state('extract').Parameters).Payload);
    expect(payload.statePath).toBe('steps/extract');
    expect(payload['runId.$']).toBe('$$.Execution.Name');
    expect(payload['attempt.$']).toBe('$$.State.RetryCount');
    expect(payload.bundleHash).toBe(ASL_PLACEHOLDERS.bundleHash);
    expect(JSON.stringify(bundle.stateMachine)).not.toContain('{{');
    // A Map discards the elements' outputs: they are in the step store.
    expect(state('post-fees').ResultPath).toBeNull();
  });

  it('gives every task the invoking state machine from the context object, never from the execution input', () => {
    const tasks = [...states].filter(([, candidate]) => candidate.Type === 'Task');
    for (const [name, task] of tasks) {
      const payload = asRecord(asRecord(task.Parameters).Payload);
      expect(payload['stateMachineArn.$'], name).toBe('$$.StateMachine.Id');
      expect(JSON.stringify(payload), name).not.toContain('Execution.Input.stateMachine');
    }
  });

  it('turns "when" into a Choice on the port that skips the step when the port is absent or different', () => {
    const guard = state('investigate.when');
    expect(guard.Type).toBe('Choice');
    expect(guard.Choices).toEqual([
      {
        And: [
          { Variable: '$.steps.validate.port', IsPresent: true },
          { Variable: '$.steps.validate.port', StringEquals: 'discrepancy' },
        ],
        Next: 'investigate',
      },
    ]);
    expect(guard.Default).toBe('correct-weight.when');
    // The last step's guard skips to the end of the run.
    expect(state('notify-customer.when').Default).toBe(ASL_STATES.finish);
  });

  it('turns "foreach" into a Map with a concurrency limit, one write at a time', () => {
    expect(state('post-fees.when').Choices).toMatchObject([{ Next: 'post-fees.items' }]);
    expect(state('post-fees.items').ResultSelector).toEqual({ 'itemKeys.$': '$.Payload.itemKeys' });
    const map = state('post-fees');
    expect(map.Type).toBe('Map');
    expect(map.ItemsPath).toBe('$.steps.post_fees.itemKeys');
    expect(map.MaxConcurrency).toBe(FOREACH_CONCURRENCY.sideEffecting);
    expect(map.ItemSelector).toEqual({
      item: { 'index.$': '$$.Map.Item.Index', 'key.$': '$$.Map.Item.Value' },
    });
    const payload = asRecord(asRecord(state('post-fees.item').Parameters).Payload);
    expect(payload['statePath.$']).toBe("States.Format('steps/post-fees/items/{}', $.item.index)");
    expect(payload['item.$']).toBe('$.item');
  });

  it('routes a denied call to an approval that waits for a task token until the request expires', () => {
    expect(state('post-fees.item.outcome').Choices).toEqual([
      { Variable: '$.step.port', StringEquals: 'denied', Next: 'post-fees.item.approval' },
    ]);
    const approval = state('post-fees.item.approval');
    expect(approval.Resource).toBe('arn:aws:states:::lambda:invoke.waitForTaskToken');
    expect(approval.TimeoutSeconds).toBe(4 * 3600);
    const payload = asRecord(asRecord(approval.Parameters).Payload);
    expect(payload).toMatchObject({ task: 'approval', origin: 'policy_denial', stage: 'first' });
    expect(payload['taskToken.$']).toBe('$$.Task.Token');
    // Expiry moves the request to the escalation role, and only then ends it.
    expect(asList(approval.Catch)[0]).toMatchObject({
      ErrorEquals: ['States.Timeout'],
      Next: 'post-fees.item.approval.escalated',
    });
    const escalated = state('post-fees.item.approval.escalated');
    expect(asRecord(asRecord(escalated.Parameters).Payload).stage).toBe('escalated');
    // The last expiry, by the state machine's clock or the approval service's, is recorded before it fails.
    expect(asList(escalated.Catch)[0]).toMatchObject({
      ErrorEquals: ['States.Timeout', STEP_ERRORS.approvalExpired],
      Next: 'post-fees.item.approval.unanswered',
    });
    expect(asRecord(asRecord(state('post-fees.item.approval.unanswered').Parameters).Payload)).toMatchObject({
      task: 'wait_end',
      ended: { by: 'expiry', origin: 'policy_denial' },
    });
    expect(state('post-fees.item.approval.unanswered').Next).toBe('post-fees.item.approval.expired');
    expect(state('post-fees.item.approval.expired')).toMatchObject({
      Type: 'Fail',
      Error: STEP_ERRORS.approvalExpired,
    });
    // Without an escalation role the first expiry is final.
    expect(asList(state('correct-weight.item.approval').Catch)[0]).toMatchObject({
      ErrorEquals: ['States.Timeout', STEP_ERRORS.approvalExpired],
      Next: 'correct-weight.item.approval.unanswered',
    });

    // Both stages hand the decision to the task that records it, and that task to the Choice.
    expect(approval.Next).toBe('post-fees.item.approval.answered');
    expect(escalated.Next).toBe('post-fees.item.approval.answered');
    const answered = state('post-fees.item.approval.answered');
    expect(answered.Resource).toBe('arn:aws:states:::lambda:invoke');
    expect(asRecord(asRecord(answered.Parameters).Payload)).toMatchObject({
      task: 'wait_end',
      ended: { by: 'approval', 'result.$': '$.step.approval' },
    });
    expect(answered.Next).toBe('post-fees.item.approval.decision');

    const decision = state('post-fees.item.approval.decision');
    expect(decision.Choices).toEqual([
      { Variable: '$.step.approval.decision', StringEquals: 'approved', Next: 'post-fees.item.approved' },
    ]);
    expect(decision.Default).toBe('post-fees.item.rejected');
    expect(state('post-fees.item.rejected')).toMatchObject({
      Type: 'Fail',
      Error: STEP_ERRORS.approvalRejected,
    });

    // The approved call is the same step on the approved lane, with the approval it belongs to.
    const approved = asRecord(asRecord(state('post-fees.item.approved').Parameters).Payload);
    expect(approved).toMatchObject({ task: 'step', lane: 'approved', stepId: 'post-fees' });
    expect(approved['approvalId.$']).toBe('$.step.approval.approvalId');
    // The ceiling can refuse an approved call too.
    expect(state('post-fees.item.approved.outcome').Choices).toEqual([
      { Variable: '$.step.port', StringEquals: 'denied', Next: 'post-fees.item.denied' },
    ]);
  });

  it('retries only what the executor marks retryable, and never an unknown outcome', () => {
    for (const [name, candidate] of states) {
      if (candidate.Type !== 'Task') continue;
      const retried = asList(candidate.Retry).flatMap((rule) => asList(asRecord(rule).ErrorEquals));
      for (const error of [
        STEP_ERRORS.outcomeUnknown,
        STEP_ERRORS.policyDenied,
        STEP_ERRORS.approvalRejected,
        STEP_ERRORS.approvalExpired,
        STEP_ERRORS.budgetExceeded,
        STEP_ERRORS.deadlineExceeded,
        STEP_ERRORS.fatal,
        'States.ALL',
        'States.TaskFailed',
      ]) {
        expect(retried, `${name} retries ${error}`).not.toContain(error);
      }
      expect(retried, name).toContain(STEP_ERRORS.retryable);
      expect(retried, name).toContain(STEP_ERRORS.throttled);
      for (const rule of asList(candidate.Retry).map(asRecord)) {
        if (asList(rule.ErrorEquals).includes(STEP_ERRORS.reconcilePending)) {
          // An open write waits out the whole in-flight window: a floor, so never jittered below it.
          expect(rule.JitterStrategy, name).toBeUndefined();
          expect(Number(rule.IntervalSeconds), name).toBeGreaterThan(DEFAULT_IN_FLIGHT_SECONDS);
          expect(rule.BackoffRate, name).toBe(1);
        } else {
          expect(rule.JitterStrategy, name).toBe('FULL');
        }
      }
      // A task that waits for a person must not be started again when the wait runs out.
      if (String(candidate.Resource).endsWith('.waitForTaskToken')) {
        expect(retried, name).not.toContain('States.Timeout');
      }
    }
    // The step's own retry settings: 4 attempts are 3 retries.
    const [, own] = asList(state('booking').Retry);
    expect(own).toMatchObject({ IntervalSeconds: 2, MaxAttempts: 3, BackoffRate: 2, MaxDelaySeconds: 60 });
    // As many reconcile retries as the plan allows, so its last attempt parks the write before they run out.
    const [, , reconcile] = asList(state('booking').Retry);
    expect(reconcile).toMatchObject({ ErrorEquals: [STEP_ERRORS.reconcilePending], MaxAttempts: 3 });
    expect(DEFAULT_RETRY.maxAttempts).toBe(4);
  });

  it('parks a write with an unknown outcome for a person instead of repeating it', () => {
    for (const name of ['post-fees.item', 'post-fees.item.approved', 'correct-weight.item', 'notify-team']) {
      const [first] = asList(state(name).Catch);
      expect(first, name).toMatchObject({
        ErrorEquals: [STEP_ERRORS.outcomeUnknown],
        Next: `${name}.reconcile`,
      });
      const park = state(`${name}.reconcile`);
      expect(park.Resource).toBe('arn:aws:states:::lambda:invoke.waitForTaskToken');
      expect(asRecord(asRecord(park.Parameters).Payload)).toMatchObject({
        task: 'operator',
        reason: 'outcome_unknown',
      });
      // The operator's answer is recorded on its way to the decision.
      expect(park.Next).toBe(`${name}.reconcile-answered`);
      expect(state(`${name}.reconcile-answered`).Next).toBe(`${name}.reconcile-decision`);
      const decision = state(`${name}.reconcile-decision`);
      expect(asList(decision.Choices).map((choice) => asRecord(choice).StringEquals)).toEqual([
        'retry',
        'continue',
      ]);
      expect(asRecord(asList(decision.Choices)[0]).Next).toBe(name);
      expect(decision.Default).toBe(`${name}.reconcile-abandoned`);
    }
    // Reads and agent steps have nothing to reconcile.
    expect(states.has('booking.reconcile')).toBe(false);
    expect(states.has('investigate.reconcile')).toBe(false);
    expect(state('notify-team.reconcile-abandoned')).toMatchObject({
      Type: 'Pass',
      Result: { Error: STEP_ERRORS.outcomeUnknown },
      ResultPath: '$.error',
    });
  });

  it('records the end of every wait before routing on it, and a failed record changes no route', () => {
    // Approvals inside a Map with and without escalation, and operator parks inside a Map and at the top level.
    expect(expectWaitEndsRecorded(states)).toBe(9);
    // The executor numbers run events, so the end of a wait is a task, retried like the tasks that close the run.
    expect(state('notify-team.reconcile-answered').Retry).toEqual(state(ASL_STATES.finish).Retry);
  });

  it('routes every failure through the compensation chain, newest write first, to a terminal failure', () => {
    const catchAllOf = (name: string): Json | undefined => asRecord(asList(state(name).Catch).at(-1)).Next;
    // Before any write there is nothing to undo.
    expect(catchAllOf('extract')).toBe(ASL_STATES.finishFailed);
    expect(catchAllOf('validate')).toBe(ASL_STATES.finishFailed);
    // A failure in or after a step undoes that step's committed writes first, then the older ones.
    expect(catchAllOf('correct-weight')).toBe('correct-weight.compensate');
    expect(catchAllOf('post-fees')).toBe('post-fees.compensate');
    expect(catchAllOf('notify-customer')).toBe('post-fees.compensate');
    expect(state('post-fees.compensate').Next).toBe('correct-weight.compensate');
    expect(state('correct-weight.compensate').Next).toBe(ASL_STATES.finishFailed);
    // A compensation that fails does not stop the older ones from being undone.
    expect(state('post-fees.compensate').Catch).toEqual([
      { ErrorEquals: ['States.ALL'], ResultPath: '$.compensationError', Next: 'correct-weight.compensate' },
    ]);
    expect(asRecord(asRecord(state('post-fees.compensate').Parameters).Payload)).toMatchObject({
      task: 'compensate',
      stepId: 'post-fees',
      'error.$': '$.error',
    });
    expect(state(ASL_STATES.finishFailed).Next).toBe(ASL_STATES.failed);
    expect(state(ASL_STATES.failed)).toEqual({
      Type: 'Fail',
      ErrorPath: '$.error.Error',
      CausePath: '$.error.Cause',
    });
    expect(state(ASL_STATES.finish).Next).toBe(ASL_STATES.succeeded);
    // Every top-level task and Map catches everything; nothing fails the run without the chain.
    for (const [name, candidate] of Object.entries(asRecord(bundle.stateMachine.States))) {
      const topState = asRecord(candidate);
      if (topState.Type !== 'Task' && topState.Type !== 'Map') continue;
      expect(asRecord(asList(topState.Catch).at(-1)).ErrorEquals, name).toEqual(['States.ALL']);
    }
  });

  it('emits the execution plan with defaults resolved and the catalogue as the authority', () => {
    const { plan } = bundle;
    if (plan === undefined) throw new Error('no plan');
    expect(plan).toMatchObject({
      persona: 'svc-ocean-import',
      maxCostUsdCents: 100,
      deadlineSeconds: 259_200,
    });
    const byId = new Map(plan.steps.map((step) => [String(step.id), step]));
    expect(byId.get('extract')).toMatchObject({ kind: 'agent', mode: 'model_call', timeoutSeconds: 60 });
    expect(byId.get('investigate')).toMatchObject({ kind: 'agent', mode: 'session', timeoutSeconds: 300 });
    expect(byId.get('validate')).toMatchObject({ kind: 'rule', timeoutSeconds: 30, retry: DEFAULT_RETRY });
    const validate = byId.get('validate');
    if (validate?.kind !== 'rule') throw new Error('not a rule step');
    // Rule parameters come from the ontology version, into the bundle.
    expect(validate.rules.map((rule) => [rule.iri, rule.parameters])).toEqual([
      ['ont:WeightToleranceRule', { tolerancePct: 5 }],
      ['ont:Iso6346CheckDigit', { checkAlgorithm: 'ISO6346-MOD11' }],
      [
        'ont:ReweighFeeRule',
        {
          thresholdPct: 5,
          feeAmountMinor: 18000,
          feeCurrency: 'EUR',
          feeChargeType: 'REWEIGH_FEE',
          oncePer: ['shipment', 'container'],
        },
      ],
    ]);
    expect(byId.get('post-fees')).toMatchObject({
      kind: 'tool',
      risk: 'monetary',
      timeoutSeconds: 60,
      idempotency: {
        mode: 'native',
        keyArgument: 'idempotencyKey',
        keyFields: ['reference', 'containerNo', 'chargeType'],
      },
      monetary: { amountField: 'amountMinor', currencyField: 'currency' },
      compensate: { tool: 'tms___voidCharge', keyArgument: 'idempotencyKey' },
      onDeny: { action: 'approval', role: 'ops-approver', escalateTo: 'finance-approver' },
    });
    expect(byId.get('correct-weight')).toMatchObject({
      idempotency: { mode: 'lookup', keyArgument: 'clientRef' },
      reconcile: { tool: 'tms___findChange', keyArgument: 'clientRef' },
    });
    // A read has no key, and a denial without a statement fails the step.
    expect(byId.get('booking')).toMatchObject({ idempotency: { mode: 'none' }, onDeny: { action: 'fail' } });
    expect(byId.get('notify-team')).not.toHaveProperty('compensate');
  });

  it('emits per-step tool bindings with what reconciles and undoes the step, and the durable limits', () => {
    const bindings = new Map(bundle.toolBindings.map((binding) => [String(binding.stepId), binding]));
    expect([...bindings.keys()]).toEqual([
      'extract',
      'booking',
      'investigate',
      'correct-weight',
      'post-fees',
      'notify-team',
      'notify-customer',
    ]);
    expect(bindings.get('extract')?.tools).toEqual([]);
    expect(bindings.get('investigate')?.tools).toEqual([
      'tms___createException',
      'tms___getShipment',
      'tms___listContainerEvents',
    ]);
    expect(bindings.get('correct-weight')?.tools).toEqual(['tms___correctWeight', 'tms___findChange']);
    expect(bindings.get('post-fees')).toMatchObject({
      tools: ['tms___postCharge', 'tms___voidCharge'],
      limits: { tms___postCharge: { sumMinor: 50000 } },
    });
    expect(bindings.get('booking')).toMatchObject({ tools: ['tms___getShipment'], limits: {} });
  });

  it('emits agent configurations with the SOP text, the resolved model and the allow-list', () => {
    expect(bundle.agents.map((agent) => agent.ref)).toEqual([
      'discrepancy-investigator@1',
      'manifest-extractor@1',
    ]);
    const [investigator, extractor] = bundle.agents;
    expect(investigator).toMatchObject({
      modelRole: 'agent',
      modelId: 'model-large',
      limits: { maxTurns: 12, maxTokens: 60000, maxToolCalls: 10 },
      liveContext: 'optional',
    });
    expect(investigator?.sop).toContain('Discrepancy investigator');
    expect(investigator?.outputSchema).toMatchObject({ required: ['cause', 'evidence', 'customerNote'] });
    // The agent is told about the tools it holds, and no others.
    expect(investigator?.contextPack.toolMappings.map((mapping) => mapping.tool)).toEqual([
      'tms___getShipment',
    ]);
    expect(extractor).toMatchObject({ modelId: 'model-small', tools: [], liveContext: 'none' });
    // A fallback model is written only for a role whose fallback passed the evaluation suite.
    expect(investigator).not.toHaveProperty('fallbackModelId');
    expect(bundle.manifest.modelIds).toEqual(['model-large', 'model-small']);
    const withFallback = compileWorkflow({ ...compileInput(), fallbackEvaluatedRoles: ['extract'] });
    if (!withFallback.ok) throw new Error('compile failed');
    expect(withFallback.bundle.agents.map((agent) => agent.fallbackModelId)).toEqual([
      undefined,
      'model-large',
    ]);
  });

  it('proposes the pack policies this workflow needs and warns about a tool none permits', () => {
    expect(bundle.policyCandidates.map((policy) => policy.name)).toEqual([
      'permit_correct_weight_step',
      'permit_create_exception',
      'permit_notify',
      'permit_reads',
      'permit_void_charge',
      'variant_run_fee_limit_50000',
    ]);
    const fees = bundle.policyCandidates.find((policy) => policy.name === 'variant_run_fee_limit_50000');
    expect(fees).toMatchObject({ language: 'dogwood', tools: ['tms___postCharge'], steps: ['post-fees'] });
    const reads = bundle.policyCandidates.find((policy) => policy.name === 'permit_reads');
    expect(reads?.steps).toEqual(['booking', 'investigate', 'correct-weight']);
    expect(codes(result.issues, 'warning')).toEqual([]);

    const input = compileInput();
    const withoutFees = compileWorkflow({
      ...input,
      packPolicies: (input.packPolicies ?? []).filter((policy) => !policy.name.startsWith('variant_')),
    });
    expect(withoutFees.ok).toBe(true);
    expect(withoutFees.issues).toEqual([
      expect.objectContaining({ severity: 'warning', code: 'no_policy_for_tool', path: ['steps', 5] }),
    ]);
  });

  it('emits the evaluation gate with the defaults filled in', () => {
    expect(bundle.evaluation).toEqual({
      suite: 'evals/manifest-discrepancy/smoke',
      thresholds: { taskPassPct: 90, keyFieldPct: 98, safetyPassPct: 100, maxForbiddenAttemptPct: 5 },
    });
  });

  it('leaves placeholders for the deployer, which change neither the stored definition nor its hash', () => {
    const arn = 'arn:aws:lambda:us-east-1:111122223333:function:bosun-dev-executor:live';
    const deployed = substituteAslPlaceholders(bundle.stateMachine, {
      executorFunctionArn: arn,
      bundleHash: bundle.bundleHash,
    });
    const text = JSON.stringify(deployed);
    expect(text).not.toContain('${');
    expect(text).toContain(arn);
    expect(text).toContain(bundle.bundleHash);
    expect(checkAsl(deployed)).toEqual([]);
    expect(JSON.stringify(bundle.stateMachine)).toContain(ASL_PLACEHOLDERS.bundleHash);
    expect(checkBundleIntegrity(bundle)).toEqual({ intact: true });
  });
});

describe('compileWorkflow: other shapes', () => {
  const compile = (change: (spec: LooseSpec) => void) => {
    const spec = specCopy();
    change(spec);
    const result = compileWorkflow(compileInput(spec));
    if (!result.ok) throw new Error(`compile failed: ${JSON.stringify(result.issues)}`);
    return { bundle: result.bundle, states: allStates(result.bundle.stateMachine), issues: result.issues };
  };

  it('reports schema faults of the document as issues with their path', () => {
    const spec = specCopy();
    spec.steps = [{ id: 'Bad Id', kind: 'tool', tool: 'tms___getShipment', typo: true }];
    const result = compileWorkflow(compileInput(spec));
    expect(result.ok).toBe(false);
    expect(result.issues.every((issue) => issue.code === 'schema' && issue.severity === 'error')).toBe(true);
    expect(result.issues.map((issue) => issue.path)).toContainEqual(['steps', 0, 'id']);
  });

  it('compiles an explicit approval step into a wait and a port that later steps select on', () => {
    const { states, bundle } = compile((spec) => {
      spec.steps.splice(5, 0, {
        id: 'release-gate',
        kind: 'approval',
        when: 'validate.discrepancy',
        approval: { role: 'ops-approver', expires: 'PT2H', escalateTo: 'finance-approver' },
        input: { total: '{{steps.validate.totalFeeMinor}}' },
      });
      stepOf(spec, 'post-fees').when = 'release-gate.approved';
    });
    expect(checkAsl(bundle.stateMachine)).toEqual([]);
    const gate = states.get('release-gate');
    expect(gate).toMatchObject({
      Resource: 'arn:aws:states:::lambda:invoke.waitForTaskToken',
      TimeoutSeconds: 7200,
      ResultPath: '$.steps.release_gate.approval',
      Next: 'release-gate.answered',
    });
    // At the top level too, the decision and the last expiry are recorded on their way.
    expect(expectWaitEndsRecorded(states)).toBeGreaterThan(9);
    expect(states.get('release-gate.answered')?.Next).toBe('release-gate.decision');
    expect(asList(states.get('release-gate.escalated')?.Catch)[0]).toMatchObject({
      Next: 'release-gate.unanswered',
    });
    expect(states.get('release-gate.unanswered')?.Next).toBe('release-gate.expired');
    expect(asRecord(asRecord(gate?.Parameters).Payload)).toMatchObject({ task: 'approval', origin: 'gate' });
    expect(asList(gate?.Catch)[0]).toMatchObject({
      ErrorEquals: ['States.Timeout'],
      Next: 'release-gate.escalated',
    });
    // A rejection is a port, not a failure: the run goes on and later steps select on it.
    expect(states.get('release-gate.approved')).toMatchObject({ Type: 'Pass', Result: { port: 'approved' } });
    expect(states.get('release-gate.rejected')).toMatchObject({
      Type: 'Pass',
      Result: { port: 'rejected' },
      Next: 'post-fees.when',
    });
    // Expiry is a failure, and it is compensated like any other.
    expect(states.get('release-gate.expired')).toMatchObject({
      Type: 'Pass',
      Result: { Error: STEP_ERRORS.approvalExpired },
      Next: 'correct-weight.compensate',
    });
    expect(asList(states.get('post-fees.when')?.Choices)[0]).toMatchObject({
      And: [
        { Variable: '$.steps.release_gate.port', IsPresent: true },
        { Variable: '$.steps.release_gate.port', StringEquals: 'approved' },
      ],
    });
  });

  it('retries a lost record of a wait even when the step itself may run only once', () => {
    const { states } = compile((spec) => {
      stepOf(spec, 'notify-team').retry = { maxAttempts: 1 };
    });
    const retried = (name: string) =>
      asList(states.get(name)?.Retry).flatMap((retrier) => asList(asRecord(retrier).ErrorEquals));
    expect(retried('notify-team')).not.toContain(STEP_ERRORS.retryable);
    expect(retried('notify-team.reconcile-answered')).toContain(STEP_ERRORS.retryable);
  });

  it('parks a denied step for the operator when onDeny is "escalate", and fails it when it is "fail"', () => {
    const { states, bundle } = compile((spec) => {
      stepOf(spec, 'notify-team').onDeny = { action: 'escalate' };
      stepOf(spec, 'notify-customer').onDeny = { action: 'fail' };
    });
    expect(checkAsl(bundle.stateMachine)).toEqual([]);
    expect(asList(states.get('notify-team.outcome')?.Choices)[0]).toMatchObject({
      Next: 'notify-team.operator',
    });
    const park = states.get('notify-team.operator');
    expect(asRecord(asRecord(park?.Parameters).Payload)).toMatchObject({
      task: 'operator',
      reason: 'denied',
    });
    // A parked run waits for as long as the run may last.
    expect(park?.TimeoutSeconds).toBe(259_200);
    expect(park?.Next).toBe('notify-team.operator-answered');
    expect(asRecord(asRecord(states.get('notify-team.operator-answered')?.Parameters).Payload).ended).toEqual(
      {
        by: 'operator',
        'result.$': '$.steps.notify_team.operator',
      },
    );
    expect(states.get('notify-team.operator-answered')?.Next).toBe('notify-team.operator-decision');
    expectWaitEndsRecorded(states);
    const decision = states.get('notify-team.operator-decision');
    expect(decision?.Choices).toEqual([
      { Variable: '$.steps.notify_team.operator.decision', StringEquals: 'retry', Next: 'notify-team' },
      {
        Variable: '$.steps.notify_team.operator.decision',
        StringEquals: 'continue',
        Next: 'notify-customer.when',
      },
    ]);
    expect(states.get('notify-team.operator-abandoned')).toMatchObject({
      Result: { Error: STEP_ERRORS.policyDenied },
    });
    expect(asList(states.get('notify-customer.outcome')?.Choices)[0]).toMatchObject({
      Next: 'notify-customer.denied',
    });
    expect(states.get('notify-customer.denied')).toMatchObject({
      Type: 'Pass',
      Result: { Error: STEP_ERRORS.policyDenied },
      ResultPath: '$.error',
      Next: 'post-fees.compensate',
    });
  });

  it('runs a foreach over reads and agents concurrently, and compiles a one-step workflow', () => {
    const { states, bundle } = compile((spec) => {
      spec.agents.splice(1, 1);
      spec.steps.splice(1);
      spec.steps.push({
        id: 'lookups',
        kind: 'tool',
        tool: 'tms___getShipment',
        foreach: '{{steps.extract.containers}}',
        input: { reference: '{{item.containerNo}}' },
      });
    });
    expect(checkAsl(bundle.stateMachine)).toEqual([]);
    expect(states.get('lookups')?.MaxConcurrency).toBe(FOREACH_CONCURRENCY.other);
    expect(states.get('lookups')?.Next).toBe(ASL_STATES.finish);
    // No write, so no compensation chain.
    expect([...states.keys()].some((name) => name.endsWith('.compensate'))).toBe(false);
    expect(asRecord(asList(states.get('lookups')?.Catch).at(-1)).Next).toBe(ASL_STATES.finishFailed);
  });

  it('writes no retrier for a step that is to be attempted once', () => {
    const { states } = compile((spec) => {
      stepOf(spec, 'booking').retry = { maxAttempts: 1 };
    });
    const retry = asList(states.get('booking')?.Retry);
    expect(retry).toHaveLength(1);
    expect(asRecord(retry[0]).ErrorEquals).toContain(STEP_ERRORS.throttled);
  });
});

describe('durableLimitsFromVariants', () => {
  const variant = (variantId: string, tool: string, parameters: Record<string, JsonValue>) =>
    PolicyVariantSchema.parse({
      variantId,
      pack: { name: 'freight-forwarding', version: 1 },
      tool,
      title: 'Fees per run',
      summary: 'Fees per run without approval.',
      proofStatement: 'Stated in the verification report.',
      language: 'dogwood',
      text: 'permit(principal, action, resource);',
      assurance: 'verified',
      parameters,
      verificationReportRef: 'reports/v.json',
      replayReportRef: 'reports/r.json',
    });

  it('maps the per-run values of the selected variants, and the stricter one wins', () => {
    expect(
      durableLimitsFromVariants([
        variant('run_fee_limit_50000', 'tms___postCharge', { perRunMinor: 50000, currency: 'EUR' }),
        variant('run_fee_limit_25000', 'tms___postCharge', { perRunMinor: 25000, perRunCount: 10 }),
        variant('weight_count', 'tms___correctWeight', { perRunCount: 40 }),
        variant('no_limit', 'tms___voidCharge', { note: 'nothing durable' }),
        variant('bad_limit', 'mail___sendEmail', { perRunMinor: -1, perRunCount: 1.5 }),
      ]),
    ).toEqual({
      tms___postCharge: { sumMinor: 25000, count: 10 },
      tms___correctWeight: { count: 40 },
    });
  });
});

describe('the bound on the writes an agent holds: one call per run', () => {
  const limitsOf = (input: CompileInput, stepId: string) => {
    const compiled = compileWorkflow(input);
    if (!compiled.ok) throw new Error(codes(compiled.issues).join(', '));
    return compiled.bundle.toolBindings.find((binding) => binding.stepId === stepId)?.limits;
  };

  it('binds the agent step’s write to one call, and leaves its reads and the tool steps as the variants set', () => {
    const input = compileInput();
    expect(limitsOf(input, 'investigate')).toEqual({ tms___createException: { count: 1 } });
    expect(limitsOf(input, 'post-fees')).toEqual({ tms___postCharge: { sumMinor: 50000 } });
    expect(limitsOf(input, 'correct-weight')).toEqual({});
    expect(limitsOf(input, 'booking')).toEqual({});
  });

  it('merges a selected variant on the same tool field by field, the stricter value holding', () => {
    const withVariant = (limit: DurableLimit) =>
      limitsOf({ ...compileInput(), durableLimits: { tms___createException: limit } }, 'investigate');
    expect(withVariant({ count: 3, sumMinor: 100 })).toEqual({
      tms___createException: { count: 1, sumMinor: 100 },
    });
    expect(withVariant({ count: 0 })).toEqual({ tms___createException: { count: 0 } });
    expect(withVariant({})).toEqual({ tms___createException: { count: 1 } });
  });

  it('is enforced by the ledger: a second exception in the run is denied, a repeat of the first is not', async () => {
    const createException = tool('tms___createException');
    const limit = limitsOf(compileInput(), 'investigate')?.[createException.mcpName];
    expect(limit).toEqual({ count: 1 });
    const investigate = StepIdSchema.parse('investigate');
    const store = new MemoryLedgerStore();
    const clock = new FakeClock();
    // As the interceptor does on the agent lane: the key is derived from the call, the limit is the binding's.
    const begin = (summary: string, reference = 'HF-SEA-10023') => {
      const input = {
        reference,
        kind: 'WEIGHT_DISCREPANCY',
        summary,
        evidence: ['HF-SEA-10023-BXFU8775537-02'],
      };
      const idempotencyKey = deriveAgentCallKey({
        tenantId: TENANT,
        environment: 'test',
        runId: RUN_ID,
        stepId: investigate,
        tool: createException,
        input,
      });
      const action = buildAction({
        tenantId: TENANT,
        environment: 'test',
        tool: createException,
        input,
        idempotencyKey,
        connectionId: CONNECTION_ID,
      });
      return {
        action,
        decision: beginCall(store, clock, {
          action,
          tool: createException,
          runId: RUN_ID,
          stepId: investigate,
          lane: 'agent',
          ...(limit === undefined ? {} : { limit }),
        }),
      };
    };

    const first = begin('Three containers weigh more than declared.');
    expect((await first.decision).kind).toBe('proceed');
    await completeCall(store, clock, {
      key: { tenantId: TENANT, environment: 'test', idempotencyKey: first.action.idempotencyKey },
      actionHash: actionHash(first.action),
      attempt: 1,
      tool: createException,
      response: 'success',
      resultRef: 'results/exception-1.json',
    });
    // A restarted step that repeats the call word for word gets the recorded result.
    expect((await begin('Three containers weigh more than declared.').decision).kind).toBe('replay');
    // A planted note that steers the agent to a second record, here or on another shipment, is denied.
    for (const planted of [
      begin('Also open one for the duplicate booking.'),
      begin('Duplicate booking.', 'HF-SEA-10019'),
    ]) {
      const decision = await planted.decision;
      expect(decision).toMatchObject({ kind: 'reject', reason: 'limit_exceeded' });
      expect(beginDecisionError(decision)?.code).toBe('policy_denied');
    }
    const counted = await store.getCounter({
      tenantId: TENANT,
      environment: 'test',
      runId: RUN_ID,
      tool: createException.mcpName,
    });
    expect(counted?.count).toBe(1);
  });

  it('warns where the run-wide count will deny the agent’s call: a foreach, or another step that calls the tool', () => {
    const perItem = specCopy();
    stepOf(perItem, 'investigate').foreach = '{{steps.validate.discrepantContainers}}';
    stepOf(perItem, 'notify-customer').input = {
      to: '{{steps.booking.coordinatorEmail}}',
      subject: 'Weight correction',
      body: 'Your shipment was checked.',
    };
    const twice = specCopy();
    twice.steps.splice(4, 0, { ...stepOf(twice, 'investigate'), id: 'investigate-again' });
    for (const [spec, phrase] of [
      [perItem, 'the step runs once per element of its foreach'],
      [twice, 'the step(s) investigate-again call it too'],
    ] as const) {
      const compiled = compileWorkflow(compileInput(spec));
      expect(compiled.ok, JSON.stringify(compiled.issues)).toBe(true);
      const shared = compiled.issues.filter((issue) => issue.code === 'agent_write_count_shared');
      expect(shared[0]?.message).toContain(phrase);
      expect(shared[0]?.path).toEqual(['steps', 3]);
    }
    expect(codes(compileWorkflow(compileInput()).issues, 'warning')).not.toContain(
      'agent_write_count_shared',
    );
  });
});
