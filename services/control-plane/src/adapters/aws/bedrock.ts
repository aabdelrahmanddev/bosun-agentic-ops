import {
  type BedrockRuntimeClient,
  ConverseCommand,
  type ConverseCommandInput,
  type ConverseCommandOutput,
} from '@aws-sdk/client-bedrock-runtime';
import { type ModelBinding, type ModelRole, PlatformError } from '@bosun/contracts';
import { type Clock, type Random, retryWithBackoff, type Sleep, withTimeout } from '@bosun/core';
import type { ModelPort, ModelRequest, ModelResponse } from '../../ports/model.ts';

/**
 * The model port on Amazon Bedrock's Converse API: the only implementation in the service. The answer is forced
 * through one tool whose input schema is the requested JSON Schema (`toolChoice` names it), so it arrives as
 * JSON. Each attempt has a time-out; throttling and transient faults are retried with core's backoff; when the
 * role's primary model keeps failing, its fallback model answers and the response says so. Model ids come from
 * the configuration (`MODEL_*` variables), never from a caller.
 */

/** Errors the same call may cure by waiting: capacity and transient service faults. */
const TRANSIENT: ReadonlySet<string> = new Set([
  'ThrottlingException',
  'ServiceUnavailableException',
  'InternalServerException',
  'ModelNotReadyException',
  'ModelTimeoutException',
  'TimeoutError',
]);

/** Errors after which the fallback model is worth asking: it may have capacity, or access, the primary has not. */
const FALL_BACK_ON: ReadonlySet<string> = new Set([
  ...TRANSIENT,
  'AccessDeniedException',
  'ResourceNotFoundException',
]);

const ATTEMPT_TIMEOUT_MS = 90_000;
const RETRY = { maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 8_000, maxElapsedMs: 180_000 } as const;

export type Converse = (input: ConverseCommandInput, signal: AbortSignal) => Promise<ConverseCommandOutput>;

export function converseWith(client: BedrockRuntimeClient): Converse {
  return (input, signal) => client.send(new ConverseCommand(input), { abortSignal: signal });
}

export interface BedrockModelOptions {
  readonly converse: Converse;
  readonly models: Readonly<Record<ModelRole, ModelBinding>>;
  readonly clock: Clock;
  readonly sleep: Sleep;
  readonly random: Random;
  /** Called after every answered call, for metrics. */
  readonly onUsage?: (usage: {
    modelId: string;
    purpose: string;
    inputTokens: number;
    outputTokens: number;
  }) => void;
}

function errorName(error: unknown): string {
  if (error instanceof PlatformError) return error.code === 'upstream_timeout' ? 'TimeoutError' : error.code;
  return typeof error === 'object' && error !== null && 'name' in error && typeof error.name === 'string'
    ? error.name
    : 'Error';
}

export class BedrockModel implements ModelPort {
  readonly #options: BedrockModelOptions;

  constructor(options: BedrockModelOptions) {
    this.#options = options;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const binding = this.#options.models[request.role];
    try {
      return await this.#call(binding.modelId, request, false);
    } catch (error) {
      if (request.signal?.aborted === true || !FALL_BACK_ON.has(errorName(error)))
        throw toPlatformError(error);
      return this.#call(binding.fallbackModelId, request, true).catch((fallbackError: unknown) => {
        throw toPlatformError(fallbackError);
      });
    }
  }

  async #call(modelId: string, request: ModelRequest, fallback: boolean): Promise<ModelResponse> {
    const { clock, sleep, random } = this.#options;
    const started = clock.now().getTime();
    const input: ConverseCommandInput = {
      modelId,
      system: [{ text: request.system }],
      messages: [{ role: 'user', content: [{ text: request.prompt }] }],
      inferenceConfig: { maxTokens: request.maxTokens, temperature: 0 },
      toolConfig: {
        tools: [
          {
            toolSpec: {
              name: request.output.name,
              description: request.output.description,
              inputSchema: { json: request.output.schema },
            },
          },
        ],
        toolChoice: { tool: { name: request.output.name } },
      },
    };
    const output = await retryWithBackoff(
      (_attempt, signal) =>
        withTimeout((attemptSignal) => this.#options.converse(input, attemptSignal), {
          timeoutMs: ATTEMPT_TIMEOUT_MS,
          sleep,
          ...(signal === undefined ? {} : { signal }),
          what: 'The model call',
        }),
      {
        ...RETRY,
        isRetryable: (error) => TRANSIENT.has(errorName(error)),
        sleep,
        random,
        clock,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      },
    );
    const toolUse = output.output?.message?.content?.find(
      (block) => block.toolUse?.name === request.output.name,
    )?.toolUse;
    if (toolUse === undefined) {
      throw new PlatformError(
        'internal',
        `The model gave no ${request.output.name} answer (stop reason ${output.stopReason ?? 'none'}).`,
      );
    }
    const inputTokens = output.usage?.inputTokens ?? 0;
    const outputTokens = output.usage?.outputTokens ?? 0;
    this.#options.onUsage?.({ modelId, purpose: request.purpose, inputTokens, outputTokens });
    return {
      output: toolUse.input,
      modelId,
      fallback,
      inputTokens,
      outputTokens,
      latencyMs: output.metrics?.latencyMs ?? clock.now().getTime() - started,
    };
  }
}

/** Bedrock's errors as the platform's codes; the message names the cause without the provider's text. */
function toPlatformError(error: unknown): PlatformError {
  if (error instanceof PlatformError) return error;
  const name = errorName(error);
  if (TRANSIENT.has(name))
    return new PlatformError('upstream_timeout', `The model is unavailable (${name}).`, { cause: error });
  return new PlatformError('internal', `The model call failed (${name}).`, { cause: error });
}
