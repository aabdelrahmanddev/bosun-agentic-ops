import type { JsonSchema, ModelRole } from '@bosun/contracts';

/**
 * The model port. Exactly one implementation exists in `src/` (Amazon Bedrock Converse, in `adapters/aws`); tests
 * use a scripted stand-in that lives under `test/` and cannot be imported from here.
 */
export interface ModelRequest {
  /** Which model role answers; the id behind it comes from the stage config. */
  readonly role: ModelRole;
  /** What the call is for, recorded with the token count: `draft-workflow`, `draft-policy`. */
  readonly purpose: string;
  readonly system: string;
  readonly prompt: string;
  /**
   * The JSON Schema the answer must satisfy. The adapter forces it as the input schema of the only tool the model
   * may call, so the answer arrives as JSON. The caller still parses it: a schema is a request, not a guarantee.
   */
  readonly output: { readonly name: string; readonly description: string; readonly schema: JsonSchema };
  readonly maxTokens: number;
  readonly signal?: AbortSignal;
}

export interface ModelResponse {
  /** The JSON the model returned for the output tool. Untrusted until parsed. */
  readonly output: unknown;
  readonly modelId: string;
  /** True when the role's fallback model answered after the primary kept failing. */
  readonly fallback: boolean;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly latencyMs: number;
}

export interface ModelPort {
  generate(request: ModelRequest): Promise<ModelResponse>;
}
