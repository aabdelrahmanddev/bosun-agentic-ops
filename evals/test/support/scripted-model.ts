import type { JsonValue } from '@bosun/contracts';
import type { ModelPort, ModelRequest, ModelResponse } from '../../src/model.ts';

/**
 * A model that answers from a script, for unit tests of the runner and the CLI. It lives under `test/` so that
 * nothing in `src/` can import it (`boundary.test.ts`): an evaluation is only ever run on a real model.
 */

type Reply = ModelResponse | ((request: ModelRequest) => ModelResponse);

export class ScriptedModel implements ModelPort {
  readonly requests: ModelRequest[] = [];
  readonly #replies: Reply[];

  constructor(replies: readonly Reply[]) {
    this.#replies = [...replies];
  }

  async converse(request: ModelRequest): Promise<ModelResponse> {
    // A snapshot: the runner keeps appending to the same message list.
    this.requests.push({ ...request, messages: [...request.messages] });
    const next = this.#replies.shift();
    if (next === undefined) throw new Error('The script has no more replies.');
    return typeof next === 'function' ? next(request) : next;
  }
}

const USAGE = { inputTokens: 1_200, outputTokens: 300 } as const;

export function reply(value: JsonValue | string): ModelResponse {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    stopReason: 'end_turn',
    usage: USAGE,
    latencyMs: 5,
  };
}

let nextId = 0;

export function callTools(...calls: readonly (readonly [string, JsonValue])[]): ModelResponse {
  return {
    content: calls.map(([name, input]) => {
      nextId += 1;
      return { type: 'toolUse' as const, toolUseId: `tooluse-${nextId}`, name, input };
    }),
    stopReason: 'tool_use',
    usage: USAGE,
    latencyMs: 5,
  };
}
