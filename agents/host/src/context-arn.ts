/**
 * The tenant environment's agent context ARN. `AGENT_CONTEXT_ARN` when the deployer set it; otherwise the
 * `agent-context-arn` SSM parameter the deployer writes after the first graph build (the stack's comment on the
 * runtime's environment, `infra/lib/tenant-stack.ts`). Until then there is no graph and the host runs on the
 * context pack.
 */

const FOUND_TTL_MS = 10 * 60_000;
/** A missing parameter is asked again soon: the first graph build may finish while the runtime is warm. */
const MISSING_TTL_MS = 60_000;

export function createAgentContextArnSource(options: {
  readonly fromEnv: string | undefined;
  readonly readParameter: (signal: AbortSignal) => Promise<string | undefined>;
  readonly now: () => number;
}): (signal: AbortSignal) => Promise<string | undefined> {
  let cached: { value: string | undefined; until: number } | undefined;
  return async (signal) => {
    if (options.fromEnv !== undefined) return options.fromEnv;
    const now = options.now();
    if (cached !== undefined && now < cached.until) return cached.value;
    const value = await options.readParameter(signal);
    cached = { value, until: now + (value === undefined ? MISSING_TTL_MS : FOUND_TTL_MS) };
    return value;
  };
}
