import {
  type Model,
  ModelCallError,
  type ModelFailure,
  type ModelRequest,
  type ModelResponse,
} from '../../src/ports.ts';

/**
 * A scripted model for tests: answers or failures in order, and every request it was given. It lives under
 * `test/` only, so nothing in `src/` can import a model that does not call Bedrock.
 */
/** `output` is answered as JSON text, `text` as is. */
export type Scripted =
  { readonly output: unknown } | { readonly text: string } | { readonly fail: ModelFailure };

export class StubModel implements Model {
  readonly requests: ModelRequest[] = [];
  constructor(private readonly script: Scripted[]) {}

  async converse(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const next = this.script.shift();
    if (next === undefined) throw new Error('the stub model has no more answers');
    if ('fail' in next) throw new ModelCallError(next.fail, `stub ${next.fail}`);
    const text = 'text' in next ? next.text : JSON.stringify(next.output);
    return { text, inputTokens: 1200, outputTokens: 80, latencyMs: 640 };
  }
}
