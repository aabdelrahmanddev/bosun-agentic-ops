import { EXECUTOR_FUNCTION_TIMEOUT_SECONDS, type RetryPlan } from '@bosun/contracts';

/**
 * The compiler's defaults (§6.3, "Retries, timeouts, dead letters"). They are written into every release
 * bundle, so a run never depends on a default that changed after its version was compiled.
 */

/** Time-out of one attempt of a step, by what the step does, in seconds. */
export const DEFAULT_TIMEOUT_SECONDS = {
  rule: 30,
  tool: 60,
  /** An agent without tools: one structured model call made by the executor. */
  modelCall: 60,
  /** An agent with tools: a session on the agent host. */
  agentSession: 300,
} as const;

/**
 * What a step task keeps beyond the step's own time-out: the function's start, reading the run state before
 * the step's clock starts, and saying how the attempt ended (the step record, the events, the answer). The
 * state of a step task times out this much after the step (D-040).
 */
export const TASK_REPORT_MARGIN_SECONDS = 30;

/**
 * The longest attempt of a step (D-040). A step runs inside one invocation of the executor function, so the
 * ceiling is the function's time-out less the report margin: a step that runs out of time then still reports
 * its own time-out instead of being stopped by Lambda. An agent session's default (300 s) is exactly this.
 */
export const MAX_STEP_TIMEOUT_SECONDS = EXECUTOR_FUNCTION_TIMEOUT_SECONDS - TASK_REPORT_MARGIN_SECONDS;

/** Step Functions ends a Standard execution after one year. */
export const MAX_DEADLINE_SECONDS = 365 * 86_400;

/** Reads, rules and model calls: 4 attempts, 2 s base, factor 2, at most 60 s, full jitter. */
export const DEFAULT_RETRY: RetryPlan = { maxAttempts: 4, intervalSeconds: 2, rate: 2, maxDelaySeconds: 60 };

/** Throttling is retried more patiently: 8 attempts over about four minutes. */
export const THROTTLE_RETRY: RetryPlan = { maxAttempts: 8, intervalSeconds: 5, rate: 2, maxDelaySeconds: 60 };

/**
 * How many elements of a `foreach` run at once. Writes run one at a time: a cumulative limit then denies the
 * same element on every run, and the order in which writes committed, which compensation reverses, is defined.
 */
export const FOREACH_CONCURRENCY = { sideEffecting: 1, other: 5 } as const;
