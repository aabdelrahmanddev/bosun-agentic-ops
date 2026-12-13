import type { RetryPlan } from '@bosun/contracts';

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

/** A step task is a Lambda invocation, which AWS ends after 15 minutes. */
export const MAX_STEP_TIMEOUT_SECONDS = 900;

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
