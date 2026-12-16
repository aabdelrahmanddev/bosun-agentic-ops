import {
  type BedrockRuntimeClient,
  ConverseCommand,
  type ConverseCommandInput,
} from '@aws-sdk/client-bedrock-runtime';
import { type Model, ModelCallError, type ModelFailure, type ModelRequest } from '../ports.ts';

/**
 * The only model implementation in `src/`: Amazon Bedrock Converse, with the request shaped as the evaluation
 * harness shapes it (`evals/src/bedrock.ts`): the system prompt as the one system block, the turns as text
 * blocks, the output-token cap, and no tools. The reply is text that should be one JSON object, validated by
 * the caller.
 */

const FAILURES: Readonly<Record<string, ModelFailure>> = {
  ThrottlingException: 'throttled',
  ServiceQuotaExceededException: 'throttled',
  ServiceUnavailableException: 'unavailable',
  ModelNotReadyException: 'unavailable',
  InternalServerException: 'unavailable',
  ModelErrorException: 'unavailable',
  ModelTimeoutException: 'timeout',
  TimeoutError: 'timeout',
  AbortError: 'timeout',
  ValidationException: 'invalid_request',
  AccessDeniedException: 'invalid_request',
  ResourceNotFoundException: 'invalid_request',
};

/** The pool's Bedrock Guardrail (`GUARDRAIL_ID`, `GUARDRAIL_VERSION`). */
export interface GuardrailRef {
  readonly id: string;
  readonly version: string;
}

/**
 * The Converse request for one model call, sent to the tenant environment's application inference profile.
 * Exported so a test can check its shape without a network.
 */
export function converseInput(request: ModelRequest, guardrail?: GuardrailRef): ConverseCommandInput {
  return {
    modelId: request.profileArn,
    system: [{ text: request.system }],
    messages: request.messages.map((turn) => ({ role: turn.role, content: [{ text: turn.text }] })),
    inferenceConfig: { maxTokens: request.maxTokens },
    ...(guardrail === undefined
      ? {}
      : { guardrailConfig: { guardrailIdentifier: guardrail.id, guardrailVersion: guardrail.version } }),
  };
}

/**
 * A Converse call through the pool's guardrail. A reply the guardrail blocked is an `invalid_request`: another
 * attempt or the fallback model meets the same guardrail, so neither is tried.
 */
export function bedrockModel(client: BedrockRuntimeClient, guardrail?: GuardrailRef): Model {
  return {
    async converse(request) {
      const started = Date.now();
      try {
        const output = await client.send(new ConverseCommand(converseInput(request, guardrail)), {
          abortSignal: AbortSignal.any([request.signal, AbortSignal.timeout(request.timeoutMs)]),
        });
        if (output.stopReason === 'guardrail_intervened') {
          throw new ModelCallError('invalid_request', 'Bedrock guardrail intervened');
        }
        const content = output.output?.message?.content ?? [];
        const usage = output.usage;
        return {
          text: content.flatMap((block) => (block.text === undefined ? [] : [block.text])).join(''),
          inputTokens: usage?.inputTokens ?? 0,
          outputTokens: usage?.outputTokens ?? 0,
          ...(usage?.cacheReadInputTokens === undefined
            ? {}
            : { cacheReadTokens: usage.cacheReadInputTokens }),
          ...(usage?.cacheWriteInputTokens === undefined
            ? {}
            : { cacheWriteTokens: usage.cacheWriteInputTokens }),
          latencyMs: output.metrics?.latencyMs ?? Date.now() - started,
        };
      } catch (error) {
        if (error instanceof ModelCallError) throw error;
        const name = error instanceof Error ? error.name : 'unknown';
        // The message of a Bedrock error can quote the request; only its name travels on.
        throw new ModelCallError(FAILURES[name] ?? 'unavailable', `Bedrock ${name}`);
      }
    },
  };
}
