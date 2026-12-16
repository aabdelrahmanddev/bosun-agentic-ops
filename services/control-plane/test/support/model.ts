import type { ModelPort, ModelRequest, ModelResponse } from '../../src/ports/model.ts';

type Answer = unknown | ((request: ModelRequest) => unknown);

/**
 * A scripted stand-in for the model, keyed by the call's purpose. It lives under `test/` so that no code in
 * `src/` can import it; a test in `boundaries.test.ts` checks that.
 */
export class ScriptedModel implements ModelPort {
  readonly calls: ModelRequest[] = [];
  readonly #answers = new Map<string, Answer[]>();

  script(purpose: string, ...answers: Answer[]): this {
    this.#answers.set(purpose, [...(this.#answers.get(purpose) ?? []), ...answers]);
    return this;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.calls.push(request);
    const queue = this.#answers.get(request.purpose) ?? [];
    const answer = queue.shift();
    if (answer === undefined) throw new Error(`No scripted model answer for "${request.purpose}".`);
    return {
      output: typeof answer === 'function' ? answer(request) : answer,
      modelId: 'test-model',
      fallback: false,
      inputTokens: 100,
      outputTokens: 50,
      latencyMs: 5,
    };
  }
}
