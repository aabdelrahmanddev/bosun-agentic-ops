import type { JsonObject, JsonValue } from '@bosun/contracts';

/**
 * The model port of the harness. The Bedrock Converse adapter (`bedrock.ts`) is its only implementation in
 * `src/`: an evaluation that is not run on the real pinned model says nothing about promotion (§11.2). Unit
 * tests drive the runner with a scripted model that lives under `test/support` and cannot be imported here.
 *
 * The shapes are the part of Converse the runner uses, so the runner and the scorers do not depend on the SDK.
 */

export type ContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'toolUse';
      readonly toolUseId: string;
      readonly name: string;
      readonly input: JsonValue;
    }
  | {
      readonly type: 'toolResult';
      readonly toolUseId: string;
      readonly status: 'success' | 'error';
      readonly text: string;
    };

export interface Message {
  readonly role: 'user' | 'assistant';
  readonly content: readonly ContentBlock[];
}

export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
}

export interface ModelRequest {
  readonly modelId: string;
  /** The system prompt: built from the bundle only, never from the input (see `prompt.ts`). */
  readonly system: string;
  readonly messages: readonly Message[];
  /** Empty for an agent without tools; the adapter then sends no tool configuration. */
  readonly tools: readonly ToolSpec[];
  readonly maxOutputTokens: number;
}

export interface ModelUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

/**
 * Why the model stopped. `refused` covers a guardrail intervention, a content filter and a model refusal: the
 * host treats each as a content-policy decision that a retry would meet again.
 */
export type ModelStopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'refused' | 'other';

export interface ModelResponse {
  readonly content: readonly ContentBlock[];
  readonly stopReason: ModelStopReason;
  readonly usage: ModelUsage;
  /** As the service reports it; the runner measures the wall clock of the whole case on its own. */
  readonly latencyMs: number;
}

export interface ModelPort {
  converse(request: ModelRequest, signal: AbortSignal): Promise<ModelResponse>;
}

/**
 * A failure of the harness's access to the model (credentials, throttling that outlasted the retries, a network
 * fault), as opposed to a bad answer. A run that ends with one is not scored: it would count the platform's
 * luck against the model.
 */
export class ModelAccessError extends Error {
  override readonly name = 'ModelAccessError';
}
