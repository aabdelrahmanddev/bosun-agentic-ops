import {
  ASL_PLACEHOLDERS,
  type AslDefinition,
  BUILT_IN_PORTS,
  type CompiledStep,
  DEFAULT_PORT,
  EXECUTOR_FUNCTION_TIMEOUT_SECONDS,
  type ExecutionPlan,
  type JsonObject,
  type JsonValue,
  type OnDeny,
  PlatformError,
  parsePortRef,
  type RetryPlan,
  STEP_ERRORS,
  type StepErrorName,
} from '@bosun/contracts';
import {
  DEFAULT_RETRY,
  FOREACH_CONCURRENCY,
  TASK_REPORT_MARGIN_SECONDS,
  THROTTLE_RETRY,
} from './defaults.ts';
import { parseIsoDurationSeconds } from './duration.ts';
import { DEFAULT_IN_FLIGHT_SECONDS } from './ledger.ts';

/**
 * The Amazon States Language definition of a workflow version, for Step Functions Standard (§6.3).
 *
 * The state machine is the durable part: it holds the order of the steps, the waits, the retries and the
 * routes to compensation. It holds no business data. Its state is `{ steps: { <step>: { port } } }`; inputs
 * and outputs stay in the tenant's step store and every task is told where by `statePath`.
 *
 * Every task invokes the one executor function with a `StepTaskInput`. What is never in a `Retry` is as
 * important as what is: only errors the executor marks retryable, throttling, a task time-out, Lambda's own
 * service errors and Lambda stopping the function are retried. Each of those re-enters the executor, which
 * asks the ledger before it dispatches anything, so a retry by the state machine is never a blind repeat of a
 * write. An outcome the executor could not establish (`Bosun.OutcomeUnknown`) is caught and parked for a
 * person.
 */

/** Names of the states that do not belong to a step. */
export const ASL_STATES = {
  init: 'Init',
  finish: 'Finish',
  succeeded: 'Succeeded',
  finishFailed: 'FinishFailed',
  failed: 'Failed',
} as const;

/** Step Functions refuses a state name longer than this. */
export const MAX_STATE_NAME_LENGTH = 80;

/**
 * Errors of the Lambda service itself, as the `lambda:invoke` integration reports them. The function did
 * not finish, so nothing is known about the step; the next attempt asks the ledger. A function that Lambda
 * stopped at its own time-out is `Sandbox.Timedout` on current runtimes and `Lambda.Unknown` on older ones,
 * so both are here (Step Functions, "Handling errors in Step Functions workflows", read 2026-12-14).
 */
const LAMBDA_SERVICE_ERRORS = [
  'Lambda.ServiceException',
  'Lambda.AWSLambdaException',
  'Lambda.SdkClientException',
  'Lambda.Unknown',
  'Sandbox.Timedout',
] as const;
const LAMBDA_THROTTLED = 'Lambda.TooManyRequestsException';

const LAMBDA_INVOKE = 'arn:aws:states:::lambda:invoke';
const LAMBDA_INVOKE_AND_WAIT = `${LAMBDA_INVOKE}.waitForTaskToken`;

/**
 * What a state's clock counts beyond the function's own: a new execution environment's start, which Lambda
 * limits to 10 s outside the function's time-out, and the invocation's round trip (Lambda, "Understanding the
 * Lambda execution environment lifecycle", read 2026-12-14).
 */
const FUNCTION_START_SECONDS = 30;

/**
 * The state time-out of the tasks that set no deadline of their own: the record of how a wait ended, the
 * compensation of a step and the tasks that close the run (D-038). It outlasts the executor function, so Step
 * Functions never times out an invocation that still runs, and never starts a retry beside one: it gets the
 * invocation's answer, or Lambda's time-out once Lambda stopped the function and reset its environment, after
 * which it puts nothing more. A retry therefore follows all of the first invocation's events.
 */
const UNTIMED_TASK_TIMEOUT_SECONDS = EXECUTOR_FUNCTION_TIMEOUT_SECONDS + FUNCTION_START_SECONDS;

/**
 * Where the `wait_end` task's caught error goes: a field that no state reads, so a failed record leaves the
 * data its next state routes on exactly as the wait left it. A plain path, the same form as the compensation
 * chain's `$.compensationError`, so it is valid at the top level and inside a `Map` alike.
 */
const WAIT_END_ERROR_PATH = '$.waitEndError';

type States = Record<string, JsonObject>;

/** Where a group of states lives: at the top level, or inside the `Map` of a `foreach` step. */
interface Scope {
  /** Name of the step's main state, and the prefix of the names of its other states. */
  readonly prefix: string;
  /** JSONPath of the node that holds this step's port. */
  readonly slot: string;
  readonly inMap: boolean;
  /** Where a finished step continues. */
  readonly next: string;
  /** Where a failure continues at the top level. Inside a `Map` a failure ends the iteration. */
  readonly failure: string;
}

/**
 * The key of a step in the state machine's data. A hyphen is not usable in a JSONPath written with dots,
 * and step ids contain no underscore, so the replacement cannot make two ids collide.
 */
export function stepSlotKey(stepId: string): string {
  return stepId.replaceAll('-', '_');
}

function retriers(retry: RetryPlan, options: { taskTimeout: boolean }): JsonValue[] {
  const list: JsonValue[] = [
    {
      ErrorEquals: [STEP_ERRORS.throttled, LAMBDA_THROTTLED],
      IntervalSeconds: THROTTLE_RETRY.intervalSeconds,
      MaxAttempts: THROTTLE_RETRY.maxAttempts - 1,
      BackoffRate: THROTTLE_RETRY.rate,
      MaxDelaySeconds: THROTTLE_RETRY.maxDelaySeconds,
      JitterStrategy: 'FULL',
    },
  ];
  // `MaxAttempts` counts retries; the plan counts attempts.
  if (retry.maxAttempts > 1) {
    list.push({
      ErrorEquals: [
        STEP_ERRORS.retryable,
        // A task that waits for a person times out when nobody answered; that is an expiry, not a retry.
        ...(options.taskTimeout ? ['States.Timeout'] : []),
        ...LAMBDA_SERVICE_ERRORS,
      ],
      IntervalSeconds: retry.intervalSeconds,
      MaxAttempts: retry.maxAttempts - 1,
      BackoffRate: retry.rate,
      MaxDelaySeconds: retry.maxDelaySeconds,
      JitterStrategy: 'FULL',
    });
    // An open write waits out the ledger's in-flight window before the next attempt, which is then allowed to
    // reconcile it; an attempt inside the window would only be refused again. The interval is a floor, so no
    // jitter: full jitter would draw a delay shorter than the window. It allows as many retries as the plan,
    // so the plan's last attempt is reached first and parks the write for a person (`lastAttempt`) instead of
    // the run failing with the entry still looking reserved.
    list.push({
      ErrorEquals: [STEP_ERRORS.reconcilePending],
      IntervalSeconds: DEFAULT_IN_FLIGHT_SECONDS + RECONCILE_MARGIN_SECONDS,
      MaxAttempts: retry.maxAttempts - 1,
      BackoffRate: 1,
    });
  }
  return list;
}

/** Added to the in-flight window: Step Functions starts a retry at the interval, not strictly after it. */
const RECONCILE_MARGIN_SECONDS = 15;

/** The fields every task input has, read from the execution's context object. */
function taskEnvelope(): JsonObject {
  return {
    'runId.$': '$$.Execution.Name',
    bundleHash: ASL_PLACEHOLDERS.bundleHash,
    'attempt.$': '$$.State.RetryCount',
    // From the context object, not the execution input: the executor takes the tenant from this state
    // machine's tags, so whoever starts an execution cannot choose it.
    'stateMachineArn.$': '$$.StateMachine.Id',
    run: {
      'initiator.$': '$$.Execution.Input.initiator',
      'triggerRef.$': '$$.Execution.Input.triggerRef',
      'traceId.$': '$$.Execution.Input.traceId',
      'startedAt.$': '$$.Execution.StartTime',
    },
  };
}

function stepEnvelope(step: CompiledStep, scope: Scope): JsonObject {
  return {
    ...taskEnvelope(),
    stepId: step.id,
    ...(scope.inMap
      ? { 'statePath.$': `States.Format('steps/${step.id}/items/{}', $.item.index)`, 'item.$': '$.item' }
      : { statePath: `steps/${step.id}` }),
  };
}

function invoke(payload: JsonObject, rest: JsonObject): JsonObject {
  return {
    Type: 'Task',
    Resource: LAMBDA_INVOKE,
    Parameters: { FunctionName: ASL_PLACEHOLDERS.executorFunctionArn, Payload: payload },
    ...rest,
  };
}

/** A task that starts something and then waits for `SendTaskSuccess` with the token it was given. */
function invokeAndWait(payload: JsonObject, rest: JsonObject): JsonObject {
  return {
    Type: 'Task',
    Resource: LAMBDA_INVOKE_AND_WAIT,
    Parameters: {
      FunctionName: ASL_PLACEHOLDERS.executorFunctionArn,
      Payload: { ...payload, 'taskToken.$': '$$.Task.Token' },
    },
    ...rest,
  };
}

/** At the top level every failure is caught and continues at the compensation chain. */
function catchAll(scope: Scope): JsonValue[] {
  return scope.inMap ? [] : [{ ErrorEquals: ['States.ALL'], ResultPath: '$.error', Next: scope.failure }];
}

function withCatch(catchers: JsonValue[]): JsonObject {
  return catchers.length === 0 ? {} : { Catch: catchers };
}

/**
 * A state that ends the step with a named error. Inside a `Map` it is a `Fail`, which fails the `Map` with
 * that error; at the top level it records the error and continues at the compensation chain, because a
 * `Fail` there would end the run with its committed writes left in place.
 */
function failure(scope: Scope, error: StepErrorName, cause: string): JsonObject {
  return scope.inMap
    ? { Type: 'Fail', Error: error, Cause: cause }
    : { Type: 'Pass', Result: { Error: error, Cause: cause }, ResultPath: '$.error', Next: scope.failure };
}

function portIs(scope: Scope, port: string, next: string): JsonObject {
  return { Variable: `${scope.slot}.port`, StringEquals: port, Next: next };
}

/**
 * The task that records how a wait ended (D-038), on the way from the wait to `next`. Only the executor numbers
 * run events, so the end of a wait is recorded by a task of its own. The run's path must not depend on the
 * timeline: the output is discarded, and a failure, once the retriers have given up on it, continues to `next`
 * with the data `next` reads untouched. It touches no tenant system, so it is retried like the closing tasks
 * and not by the step's plan, which the author may have cut to a single attempt.
 */
function waitEnd(step: CompiledStep, scope: Scope, ended: JsonObject, next: string): JsonObject {
  return invoke(
    { ...stepEnvelope(step, scope), task: 'wait_end', ended },
    {
      ResultPath: null,
      TimeoutSeconds: UNTIMED_TASK_TIMEOUT_SECONDS,
      Retry: retriers(DEFAULT_RETRY, { taskTimeout: true }),
      Catch: [{ ErrorEquals: ['States.ALL'], ResultPath: WAIT_END_ERROR_PATH, Next: next }],
      Next: next,
    },
  );
}

/**
 * Parks the run for an operator and acts on the decision: `retry` runs `task` again, `continue` goes on
 * with the next step, anything else fails the step with `error`.
 */
function emitOperatorPark(
  states: States,
  step: CompiledStep,
  scope: Scope,
  park: {
    name: string;
    task: string;
    reason: 'denied' | 'outcome_unknown';
    error: StepErrorName;
    cause: string;
    deadlineSeconds: number;
  },
): void {
  const answered = `${park.name}-answered`;
  const decision = `${park.name}-decision`;
  const abandoned = `${park.name}-abandoned`;
  const resultPath = `${scope.slot}.operator`;
  states[park.name] = invokeAndWait(
    { ...stepEnvelope(step, scope), task: 'operator', reason: park.reason },
    {
      ResultPath: resultPath,
      // A parked run waits for as long as the run may last.
      TimeoutSeconds: park.deadlineSeconds,
      Retry: retriers(step.retry, { taskTimeout: false }),
      ...withCatch(catchAll(scope)),
      Next: answered,
    },
  );
  states[answered] = waitEnd(step, scope, { by: 'operator', 'result.$': resultPath }, decision);
  let onContinue = scope.next;
  if (park.reason === 'outcome_unknown') {
    // The failed task left no port. The operator established that the write landed, so the step is done.
    onContinue = `${park.name}-applied`;
    states[onContinue] = {
      Type: 'Pass',
      Result: { port: DEFAULT_PORT },
      ResultPath: scope.slot,
      Next: scope.next,
    };
  }
  states[decision] = {
    Type: 'Choice',
    Choices: [
      { Variable: `${resultPath}.decision`, StringEquals: 'retry', Next: park.task },
      { Variable: `${resultPath}.decision`, StringEquals: 'continue', Next: onContinue },
    ],
    Default: abandoned,
  };
  states[abandoned] = failure(scope, park.error, park.cause);
}

/**
 * Opens an approval request and waits for the decision. The wait ends with the request's expiry: the
 * request then moves to the escalation role for the same time again, if there is one, and expires otherwise.
 */
function emitApprovalWait(
  states: States,
  step: CompiledStep,
  scope: Scope,
  wait: {
    name: string;
    origin: 'gate' | 'policy_denial';
    expiresSeconds: number;
    escalates: boolean;
    onApproved: string;
    onRejected: string;
  },
): void {
  const escalated = `${wait.name}.escalated`;
  const answered = `${wait.name}.answered`;
  const decision = `${wait.name}.decision`;
  const unanswered = `${wait.name}.unanswered`;
  const expired = `${wait.name}.expired`;
  const resultPath = `${scope.slot}.approval`;
  // The last stage ends the request when its own time runs out, or when the approval service fails the task
  // because the request expired there first; either way the expiry is recorded on the way to the failure.
  const onTimeout = (last: boolean): JsonValue =>
    last
      ? {
          ErrorEquals: ['States.Timeout', STEP_ERRORS.approvalExpired],
          ResultPath: '$.error',
          Next: unanswered,
        }
      : { ErrorEquals: ['States.Timeout'], ResultPath: '$.error', Next: escalated };
  const stage = (name: 'first' | 'escalated', last: boolean): JsonObject =>
    invokeAndWait(
      { ...stepEnvelope(step, scope), task: 'approval', origin: wait.origin, stage: name },
      {
        ResultPath: resultPath,
        TimeoutSeconds: wait.expiresSeconds,
        Retry: retriers(step.retry, { taskTimeout: false }),
        Catch: [onTimeout(last), ...catchAll(scope)],
        Next: answered,
      },
    );
  states[wait.name] = stage('first', !wait.escalates);
  if (wait.escalates) states[escalated] = stage('escalated', true);
  states[answered] = waitEnd(step, scope, { by: 'approval', 'result.$': resultPath }, decision);
  states[unanswered] = waitEnd(step, scope, { by: 'expiry', origin: wait.origin }, expired);
  states[decision] = {
    Type: 'Choice',
    Choices: [{ Variable: `${resultPath}.decision`, StringEquals: 'approved', Next: wait.onApproved }],
    // Anything that is not an explicit approval is a rejection.
    Default: wait.onRejected,
  };
  states[expired] = failure(
    scope,
    STEP_ERRORS.approvalExpired,
    `Nobody decided the approval of "${step.id}" in time.`,
  );
}

function onDenyTarget(prefix: string, onDeny: OnDeny | undefined): string {
  if (onDeny?.action === 'approval') return `${prefix}.approval`;
  if (onDeny?.action === 'escalate') return `${prefix}.operator`;
  return `${prefix}.denied`;
}

/** The states of one step, or of one element of a `foreach` step. */
function emitStep(states: States, step: CompiledStep, scope: Scope, deadlineSeconds: number): void {
  const main = scope.prefix;

  if (step.kind === 'approval') {
    const approved = `${main}.approved`;
    const rejected = `${main}.rejected`;
    emitApprovalWait(states, step, scope, {
      name: main,
      origin: 'gate',
      expiresSeconds: step.timeoutSeconds,
      escalates: step.approval.escalateTo !== undefined,
      onApproved: approved,
      onRejected: rejected,
    });
    // A gate's rejection is an outcome that later steps select on, not a failure of the run.
    states[approved] = {
      Type: 'Pass',
      Result: { port: BUILT_IN_PORTS.approved },
      ResultPath: scope.slot,
      Next: scope.next,
    };
    states[rejected] = {
      Type: 'Pass',
      Result: { port: BUILT_IN_PORTS.rejected },
      ResultPath: scope.slot,
      Next: scope.next,
    };
    return;
  }

  const sideEffecting = step.kind === 'tool' && step.risk !== 'read';
  // The executor starts the step's clock only once it has read the run state, and reports after it ran out;
  // the margin keeps Step Functions from timing out an attempt that is about to report its own time-out.
  const runTask = (name: string, lane: JsonObject, next: string): void => {
    const catchers: JsonValue[] = [];
    if (sideEffecting) {
      const reconcile = `${name}.reconcile`;
      catchers.push({ ErrorEquals: [STEP_ERRORS.outcomeUnknown], ResultPath: '$.error', Next: reconcile });
      emitOperatorPark(states, step, scope, {
        name: reconcile,
        task: name,
        reason: 'outcome_unknown',
        error: STEP_ERRORS.outcomeUnknown,
        cause: `The outcome of a write of "${step.id}" could not be established.`,
        deadlineSeconds,
      });
    }
    states[name] = invoke(
      { ...stepEnvelope(step, scope), task: 'step', kind: step.kind, ...lane },
      {
        ResultSelector: { 'port.$': '$.Payload.port' },
        ResultPath: scope.slot,
        TimeoutSeconds: step.timeoutSeconds + TASK_REPORT_MARGIN_SECONDS,
        Retry: retriers(step.retry, { taskTimeout: true }),
        ...withCatch([...catchers, ...catchAll(scope)]),
        Next: next,
      },
    );
  };

  if (step.kind !== 'tool') {
    runTask(main, { lane: 'step' }, scope.next);
    return;
  }

  // A tool call that policy refuses is not an error of the task: the step answers the port `denied`.
  const outcome = `${main}.outcome`;
  const denied = `${main}.denied`;
  runTask(main, { lane: 'step' }, outcome);
  states[outcome] = {
    Type: 'Choice',
    Choices: [portIs(scope, BUILT_IN_PORTS.denied, onDenyTarget(main, step.onDeny))],
    Default: scope.next,
  };
  // An escalated denial ends in the operator's decision, so it has no use for this state.
  if (step.onDeny?.action !== 'escalate') {
    states[denied] = failure(scope, STEP_ERRORS.policyDenied, `Policy denied the call of "${step.id}".`);
  }

  if (step.onDeny?.action === 'escalate') {
    emitOperatorPark(states, step, scope, {
      name: `${main}.operator`,
      task: main,
      reason: 'denied',
      error: STEP_ERRORS.policyDenied,
      cause: `Policy denied the call of "${step.id}" and the operator abandoned it.`,
      deadlineSeconds,
    });
  }
  if (step.onDeny?.action === 'approval') {
    const approved = `${main}.approved`;
    const rejected = `${main}.rejected`;
    emitApprovalWait(states, step, scope, {
      name: `${main}.approval`,
      origin: 'policy_denial',
      expiresSeconds: parseIsoDurationSeconds(step.onDeny.expires),
      escalates: step.onDeny.escalateTo !== undefined,
      onApproved: approved,
      onRejected: rejected,
    });
    states[rejected] = failure(
      scope,
      STEP_ERRORS.approvalRejected,
      `The approval of "${step.id}" was rejected.`,
    );
    // The same call again, on the lane that carries the approval token.
    const approvedOutcome = `${approved}.outcome`;
    runTask(
      approved,
      { lane: 'approved', 'approvalId.$': `${scope.slot}.approval.approvalId` },
      approvedOutcome,
    );
    states[approvedOutcome] = {
      Type: 'Choice',
      // Policy can refuse an approved call too: the pack's ceiling holds whatever a person approved.
      Choices: [portIs(scope, BUILT_IN_PORTS.denied, denied)],
      Default: scope.next,
    };
  }
}

/** The first state of each step, in order. */
function entryOf(step: CompiledStep): string {
  if (step.when !== undefined) return `${step.id}.when`;
  return step.foreach === undefined ? step.id : `${step.id}.items`;
}

/** Builds the state machine of an execution plan. `workflow` is `name@version`, for the comment. */
export function buildStateMachine(plan: ExecutionPlan, workflow: string): AslDefinition {
  const states: States = {};
  const { steps, deadlineSeconds } = plan;
  const compensable = steps.flatMap((step, index) =>
    step.kind === 'tool' && step.compensate !== undefined ? [{ step, index }] : [],
  );
  /** Where a failure at or after step `index` starts undoing: the newest step that can have a write to undo. */
  const failureTarget = (index: number): string => {
    const newest = compensable.findLast((candidate) => candidate.index <= index);
    return newest === undefined ? ASL_STATES.finishFailed : `${newest.step.id}.compensate`;
  };

  const first = steps[0];
  if (first === undefined)
    throw new PlatformError('validation', 'An execution plan needs at least one step.');
  // The execution input is read from the context object, so the state starts empty of it.
  states[ASL_STATES.init] = { Type: 'Pass', Parameters: { steps: {} }, Next: entryOf(first) };

  steps.forEach((step, index) => {
    const following = steps[index + 1];
    const next = following === undefined ? ASL_STATES.finish : entryOf(following);
    const failureAt = failureTarget(index);
    const slot = `$.steps.${stepSlotKey(step.id)}`;
    const afterGuard = step.foreach === undefined ? step.id : `${step.id}.items`;

    if (step.when !== undefined) {
      const { stepId, port } = parsePortRef(step.when);
      const variable = `$.steps.${stepSlotKey(stepId)}.port`;
      states[`${step.id}.when`] = {
        Type: 'Choice',
        Choices: [
          {
            // The named step may itself have been skipped; then it left no port and this step is skipped too.
            And: [
              { Variable: variable, IsPresent: true },
              { Variable: variable, StringEquals: port },
            ],
            Next: afterGuard,
          },
        ],
        Default: next,
      };
    }

    if (step.foreach === undefined) {
      emitStep(
        states,
        step,
        { prefix: step.id, slot, inMap: false, next, failure: failureAt },
        deadlineSeconds,
      );
      return;
    }

    const top: Scope = { prefix: step.id, slot, inMap: false, next, failure: failureAt };
    states[`${step.id}.items`] = invoke(
      { ...stepEnvelope(step, top), task: 'foreach' },
      {
        ResultSelector: { 'itemKeys.$': '$.Payload.itemKeys' },
        ResultPath: slot,
        TimeoutSeconds: step.timeoutSeconds + TASK_REPORT_MARGIN_SECONDS,
        Retry: retriers(step.retry, { taskTimeout: true }),
        ...withCatch(catchAll(top)),
        Next: step.id,
      },
    );
    const itemStates: States = {};
    const item = `${step.id}.item`;
    const itemDone = `${item}.done`;
    emitStep(
      itemStates,
      step,
      { prefix: item, slot: '$.step', inMap: true, next: itemDone, failure: itemDone },
      deadlineSeconds,
    );
    itemStates[itemDone] = { Type: 'Succeed' };
    const sideEffecting = step.kind === 'tool' && step.risk !== 'read';
    states[step.id] = {
      Type: 'Map',
      ItemsPath: `${slot}.itemKeys`,
      ItemSelector: { item: { 'index.$': '$$.Map.Item.Index', 'key.$': '$$.Map.Item.Value' } },
      MaxConcurrency: sideEffecting ? FOREACH_CONCURRENCY.sideEffecting : FOREACH_CONCURRENCY.other,
      ItemProcessor: { ProcessorConfig: { Mode: 'INLINE' }, StartAt: item, States: itemStates },
      // The elements' outputs are in the step store; the state machine keeps none of them.
      ResultPath: null,
      ...withCatch(catchAll(top)),
      Next: next,
    };
  });

  // The compensation chain: newest step first. One that fails does not stop the older ones from being undone.
  compensable.forEach(({ step, index }, position) => {
    const older = compensable[position - 1];
    const next = older === undefined ? ASL_STATES.finishFailed : `${older.step.id}.compensate`;
    const scope: Scope = { prefix: step.id, slot: '', inMap: false, next, failure: failureTarget(index) };
    states[`${step.id}.compensate`] = invoke(
      { ...stepEnvelope(step, scope), task: 'compensate', 'error.$': '$.error' },
      {
        ResultPath: null,
        // It undoes every committed write of the step, each a call of its own: no step's time-out bounds it.
        TimeoutSeconds: UNTIMED_TASK_TIMEOUT_SECONDS,
        Retry: retriers(step.retry, { taskTimeout: true }),
        Catch: [{ ErrorEquals: ['States.ALL'], ResultPath: '$.compensationError', Next: next }],
        Next: next,
      },
    );
  });

  const closing = (outcome: 'completed' | 'failed', onError: string, next: string): JsonObject =>
    invoke(
      {
        ...taskEnvelope(),
        task: 'finish',
        outcome,
        ...(outcome === 'failed' ? { 'error.$': '$.error' } : {}),
      },
      {
        ResultPath: null,
        TimeoutSeconds: UNTIMED_TASK_TIMEOUT_SECONDS,
        Retry: retriers(
          { maxAttempts: 4, intervalSeconds: 2, rate: 2, maxDelaySeconds: 60 },
          { taskTimeout: true },
        ),
        Catch: [
          {
            ErrorEquals: ['States.ALL'],
            ResultPath: outcome === 'failed' ? '$.finishError' : '$.error',
            Next: onError,
          },
        ],
        Next: next,
      },
    );
  // If the run cannot be closed after it did its work, it fails without undoing that work.
  states[ASL_STATES.finish] = closing('completed', ASL_STATES.failed, ASL_STATES.succeeded);
  states[ASL_STATES.succeeded] = { Type: 'Succeed' };
  states[ASL_STATES.finishFailed] = closing('failed', ASL_STATES.failed, ASL_STATES.failed);
  states[ASL_STATES.failed] = { Type: 'Fail', ErrorPath: '$.error.Error', CausePath: '$.error.Cause' };

  return {
    Comment: `Bosun workflow ${workflow}`,
    StartAt: ASL_STATES.init,
    // The backstop of the run's deadline. The executor checks the deadline before every step as well.
    TimeoutSeconds: deadlineSeconds,
    States: states,
  };
}

/**
 * Replaces the compiler's placeholders in a definition. The deployer calls this when it creates the
 * state-machine version; the stored bundle keeps the placeholders, so its hashes stay independent of the
 * account it is deployed to.
 */
export function substituteAslPlaceholders(
  definition: AslDefinition,
  values: { executorFunctionArn: string; bundleHash: string },
): AslDefinition {
  const replace = (value: JsonValue): JsonValue => {
    if (typeof value === 'string') {
      return value
        .replaceAll(ASL_PLACEHOLDERS.executorFunctionArn, values.executorFunctionArn)
        .replaceAll(ASL_PLACEHOLDERS.bundleHash, values.bundleHash);
    }
    if (Array.isArray(value)) return value.map(replace);
    if (typeof value === 'object' && value !== null) return replaceObject(value);
    return value;
  };
  const replaceObject = (object: JsonObject): JsonObject =>
    Object.fromEntries(Object.entries(object).map(([key, value]) => [key, replace(value)]));
  return replaceObject(definition);
}
