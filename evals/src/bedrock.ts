import {
  type ContentBlock as BedrockContentBlock,
  type Message as BedrockMessage,
  type BedrockRuntimeClient,
  ConverseCommand,
  type ConverseCommandOutput,
  type StopReason,
  type Tool,
} from '@aws-sdk/client-bedrock-runtime';
import { JsonValueSchema } from '@bosun/contracts';
import { type Clock, retryWithBackoff, type Sleep, withTimeout } from '@bosun/core';
import {
  type ContentBlock,
  type Message,
  ModelAccessError,
  type ModelPort,
  type ModelRequest,
  type ModelResponse,
  type ModelStopReason,
} from './model.ts';
import { realSleep, systemClock } from './system.ts';

/**
 * The model port on Amazon Bedrock's Converse API: the same API the agent host reaches through the Strands
 * Bedrock provider, with the same request timeout and retry budget, so an evaluated latency is one the platform
 * would see. The client is built by the caller (region from the stage configuration, credentials from the
 * default chain) and must be created with `maxAttempts: 1`: retries are this adapter's, through core's
 * `retryWithBackoff`, so they are bounded and visible rather than stacked on the SDK's own.
 */

/** The host's per-request timeout (`requestTimeout` in `agents/host/src/model.ts`). */
const REQUEST_TIMEOUT_MS = 120_000;

/** The host's retry budget for one model call (`DEFAULT_MODEL_RETRY`). */
const RETRY = { maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 8_000 } as const;

/** Errors the same call may cure by waiting: capacity and transient service faults. */
const RETRYABLE: ReadonlySet<string> = new Set([
  'ThrottlingException',
  'ServiceUnavailableException',
  'InternalServerException',
  'ModelNotReadyException',
  'ModelTimeoutException',
]);

function errorName(error: unknown): string {
  return typeof error === 'object' && error !== null && 'name' in error && typeof error.name === 'string'
    ? error.name
    : 'Error';
}

function toBedrockBlock(block: ContentBlock): BedrockContentBlock {
  switch (block.type) {
    case 'text':
      return { text: block.text };
    case 'toolUse':
      return { toolUse: { toolUseId: block.toolUseId, name: block.name, input: block.input } };
    case 'toolResult':
      return {
        toolResult: { toolUseId: block.toolUseId, status: block.status, content: [{ text: block.text }] },
      };
  }
}

function toBedrockMessage(message: Message): BedrockMessage {
  return { role: message.role, content: message.content.map(toBedrockBlock) };
}

function fromBedrockBlocks(blocks: readonly BedrockContentBlock[]): ContentBlock[] {
  return blocks.flatMap((block): ContentBlock[] => {
    if (block.text !== undefined) return [{ type: 'text', text: block.text }];
    if (block.toolUse !== undefined) {
      const input = JsonValueSchema.safeParse(block.toolUse.input);
      return [
        {
          type: 'toolUse',
          toolUseId: block.toolUse.toolUseId ?? '',
          name: block.toolUse.name ?? '',
          // Arguments that are not JSON reach the tool as null and fail its schema, as at the gateway.
          input: input.success ? input.data : null,
        },
      ];
    }
    // Reasoning and other blocks are not part of the answer.
    return [];
  });
}

export function mapStopReason(reason: StopReason | undefined): ModelStopReason {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'end_turn';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
      return 'max_tokens';
    case 'guardrail_intervened':
    case 'content_filtered':
      return 'refused';
    default:
      return 'other';
  }
}

function toResponse(output: ConverseCommandOutput, measuredMs: number): ModelResponse {
  const usage = output.usage;
  return {
    content: fromBedrockBlocks(output.output?.message?.content ?? []),
    stopReason: mapStopReason(output.stopReason),
    usage: {
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
      ...(usage?.cacheReadInputTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadInputTokens }),
      ...(usage?.cacheWriteInputTokens === undefined
        ? {}
        : { cacheWriteTokens: usage.cacheWriteInputTokens }),
    },
    latencyMs: output.metrics?.latencyMs ?? measuredMs,
  };
}

export interface BedrockModelOptions {
  readonly client: BedrockRuntimeClient;
  readonly clock?: Clock;
  readonly sleep?: Sleep;
}

export class BedrockConverseModel implements ModelPort {
  readonly #client: BedrockRuntimeClient;
  readonly #clock: Clock;
  readonly #sleep: Sleep;

  constructor(options: BedrockModelOptions) {
    this.#client = options.client;
    this.#clock = options.clock ?? systemClock;
    this.#sleep = options.sleep ?? realSleep;
  }

  async converse(request: ModelRequest, signal: AbortSignal): Promise<ModelResponse> {
    const tools: Tool[] = request.tools.map((tool) => ({
      toolSpec: { name: tool.name, description: tool.description, inputSchema: { json: tool.inputSchema } },
    }));
    const command = new ConverseCommand({
      modelId: request.modelId,
      system: [{ text: request.system }],
      messages: request.messages.map(toBedrockMessage),
      inferenceConfig: { maxTokens: request.maxOutputTokens },
      ...(tools.length === 0 ? {} : { toolConfig: { tools } }),
    });
    try {
      return await retryWithBackoff(
        async (_attempt, retrySignal) => {
          const startedAt = this.#clock.now().getTime();
          const output = await withTimeout(
            (callSignal) => this.#client.send(command, { abortSignal: callSignal }),
            {
              timeoutMs: REQUEST_TIMEOUT_MS,
              sleep: this.#sleep,
              ...(retrySignal === undefined ? {} : { signal: retrySignal }),
              what: 'The model call',
            },
          );
          return toResponse(output, this.#clock.now().getTime() - startedAt);
        },
        {
          ...RETRY,
          isRetryable: (error) => RETRYABLE.has(errorName(error)),
          sleep: this.#sleep,
          random: Math.random,
          clock: this.#clock,
          signal,
        },
      );
    } catch (error) {
      // The step's own deadline is the runner's to report.
      if (signal.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new ModelAccessError(`${errorName(error)}: ${message}`, { cause: error });
    }
  }
}
