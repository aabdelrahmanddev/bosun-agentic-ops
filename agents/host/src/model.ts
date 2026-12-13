import {
  BedrockModel,
  DefaultModelRetryStrategy,
  ExponentialBackoff,
  type Model,
  ModelRouter,
  ModelThrottledError,
  RoutingCandidate,
  type RoutingContext,
  type RoutingStrategy,
} from '@strands-agents/sdk';

/**
 * Model selection and fallback (§6.8).
 *
 * Retries come first: the SDK's `DefaultModelRetryStrategy` retries throttling (and network errors) with
 * backoff on the same model. When an error of an outage class is still there after the retries, the SDK's
 * `ModelRouter` asks its strategy, and `FallbackOnOutage` answers with the agent's fallback model, once. A
 * model call that failed produced no tool call, so a switch can only happen between model calls, never in the
 * middle of a tool call. Every other error (a malformed request, access denied, an oversized context, a
 * guardrail) fails the same way on any model and surfaces unchanged.
 */

/** AWS error names that mean the model or the service is out of capacity or down. */
const OUTAGE_ERROR_NAMES: ReadonlySet<string> = new Set([
  'ThrottlingException',
  'ServiceUnavailableException',
  'InternalServerException',
  'ModelNotReadyException',
  'ModelTimeoutException',
  'ModelStreamErrorException',
]);

/**
 * True for an error the fallback model may cure. The Bedrock provider rethrows AWS errors as they are, and the
 * SDK wraps anything that is not its own `ModelError` in one with the original as `cause`, so the cause chain is
 * walked.
 */
export function isFallbackError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof ModelThrottledError) return true;
    if (typeof current === 'object') {
      const name = 'name' in current ? current.name : undefined;
      if (typeof name === 'string' && OUTAGE_ERROR_NAMES.has(name)) return true;
      // An AWS SDK service error of the server side, whatever its name.
      if ('$fault' in current && current.$fault === 'server') return true;
      current = 'cause' in current ? current.cause : undefined;
    } else {
      return false;
    }
  }
  return false;
}

/**
 * Chooses the primary model, and switches to the fallback once after an outage-class failure of the primary.
 * One instance serves one host invocation, so after a switch the repair turn starts on the fallback too
 * instead of waiting out the primary's outage a second time.
 */
export class FallbackOnOutage implements RoutingStrategy {
  #switched = false;
  readonly #primary: RoutingCandidate;
  readonly #fallback: RoutingCandidate;
  readonly #onSwitch: (error: Error) => void;

  constructor(primary: RoutingCandidate, fallback: RoutingCandidate, onSwitch: (error: Error) => void) {
    this.#primary = primary;
    this.#fallback = fallback;
    this.#onSwitch = onSwitch;
  }

  get switched(): boolean {
    return this.#switched;
  }

  async select(context: RoutingContext): Promise<RoutingCandidate | undefined> {
    if (context.attempts.length === 0) return this.#switched ? this.#fallback : this.#primary;
    if (this.#switched) return undefined;
    const last = context.attempts.at(-1);
    if (last?.candidate !== this.#primary || last.exception === undefined) return undefined;
    if (!isFallbackError(last.exception)) return undefined;
    this.#switched = true;
    this.#onSwitch(last.exception);
    return this.#fallback;
  }
}

export interface ModelSelection {
  /** What the agent is built with: the primary model, or a router over primary and fallback. */
  readonly agentModel: Model | ModelRouter;
  readonly primary: Model;
  readonly fallback: Model | undefined;
}

export function selectModels(
  primary: Model,
  fallback: Model | undefined,
  onSwitch: (error: Error) => void,
): ModelSelection {
  if (fallback === undefined) return { agentModel: primary, primary, fallback };
  const primaryCandidate = new RoutingCandidate({ model: primary, name: 'primary' });
  const fallbackCandidate = new RoutingCandidate({ model: fallback, name: 'fallback' });
  const router = new ModelRouter([primaryCandidate, fallbackCandidate], {
    strategy: new FallbackOnOutage(primaryCandidate, fallbackCandidate, onSwitch),
    maxSwitches: 1,
  });
  return { agentModel: router, primary, fallback };
}

export interface ModelRetrySettings {
  readonly maxAttempts: number;
  readonly baseMs: number;
  readonly maxMs: number;
}

/**
 * The SDK's default waits up to 6 attempts from a 4 s base, which can outlast a 300 s agent step on its own.
 * Three attempts within seconds, then the fallback, then the step's own retry policy in the state machine.
 */
export const DEFAULT_MODEL_RETRY: ModelRetrySettings = { maxAttempts: 3, baseMs: 1_000, maxMs: 8_000 };

export function createRetryStrategy(settings: ModelRetrySettings): DefaultModelRetryStrategy {
  return new DefaultModelRetryStrategy({
    maxAttempts: settings.maxAttempts,
    backoff: new ExponentialBackoff({ baseMs: settings.baseMs, maxMs: settings.maxMs }),
  });
}

export interface BedrockSettings {
  readonly region: string;
  /** Output tokens per call. */
  readonly maxTokens: number;
  readonly guardrail: { readonly id: string; readonly version: string } | undefined;
}

/**
 * A Bedrock model through the Converse stream API, called through the tenant environment's application
 * inference profile of `target.modelId`, with the guardrail when one is configured.
 *
 * The SDK reads what it knows about a model (context window, prompt caching, reasoning) from the model id it
 * is given, and a profile ARN names no model; so that knowledge is read for the model id and handed over.
 */
export function createBedrockModel(
  target: { readonly modelId: string; readonly profileArn: string },
  settings: BedrockSettings,
): BedrockModel {
  const common = {
    region: settings.region,
    maxTokens: settings.maxTokens,
    stream: true,
    requestTimeout: 120_000,
    ...(settings.guardrail === undefined
      ? {}
      : {
          guardrailConfig: {
            guardrailIdentifier: settings.guardrail.id,
            guardrailVersion: settings.guardrail.version,
          },
        }),
  };
  const modelInfo = new BedrockModel({ ...common, modelId: target.modelId }).modelInfo;
  return new BedrockModel({ ...common, modelId: target.profileArn, modelInfo });
}
