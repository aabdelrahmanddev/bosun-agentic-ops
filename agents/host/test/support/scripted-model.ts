import {
  type BaseModelConfig,
  type Message,
  Model,
  type ModelStreamEvent,
  type StreamOptions,
} from '@strands-agents/sdk';

/**
 * A model that answers from a script, implementing the SDK's `Model` so the real Strands loop runs around it.
 * It records every request it receives, so a test can assert on exactly what the model was shown.
 */

export interface ScriptedToolUse {
  readonly name: string;
  readonly input: Record<string, unknown>;
}

export type ScriptStep =
  | { readonly text: string; readonly usage?: { input: number; output: number } }
  | { readonly toolUses: readonly ScriptedToolUse[]; readonly usage?: { input: number; output: number } }
  | { readonly error: Error };

export interface RecordedRequest {
  readonly systemPrompt: string;
  readonly toolNames: readonly string[];
  /** The conversation as JSON, as the provider would receive it. */
  readonly messages: readonly unknown[];
}

let toolUseCounter = 0;

export class ScriptedModel extends Model<BaseModelConfig> {
  #config: BaseModelConfig;
  readonly #script: ScriptStep[];
  readonly requests: RecordedRequest[] = [];

  constructor(modelId: string, script: readonly ScriptStep[]) {
    super();
    this.#config = { modelId };
    this.#script = [...script];
  }

  updateConfig(config: BaseModelConfig): void {
    this.#config = { ...this.#config, ...config };
  }

  getConfig(): BaseModelConfig {
    return this.#config;
  }

  get remaining(): number {
    return this.#script.length;
  }

  async *stream(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    const system = options?.systemPrompt;
    this.requests.push({
      systemPrompt: typeof system === 'string' ? system : JSON.stringify(system ?? null),
      toolNames: (options?.toolSpecs ?? []).map((spec) => spec.name),
      messages: messages.map((message) => message.toJSON()),
    });
    const step = this.#script.shift();
    if (step === undefined) throw new Error('the model script is exhausted');
    if ('error' in step) throw step.error;

    yield { type: 'modelMessageStartEvent', role: 'assistant' };
    if ('text' in step) {
      yield { type: 'modelContentBlockStartEvent' };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: step.text } };
      yield { type: 'modelContentBlockStopEvent' };
    } else {
      for (const use of step.toolUses) {
        toolUseCounter += 1;
        yield {
          type: 'modelContentBlockStartEvent',
          start: { type: 'toolUseStart', name: use.name, toolUseId: `tooluse_${toolUseCounter}` },
        };
        yield {
          type: 'modelContentBlockDeltaEvent',
          delta: { type: 'toolUseInputDelta', input: JSON.stringify(use.input) },
        };
        yield { type: 'modelContentBlockStopEvent' };
      }
    }
    yield { type: 'modelMessageStopEvent', stopReason: 'text' in step ? 'endTurn' : 'toolUse' };
    const usage = step.usage ?? { input: 100, output: 20 };
    yield {
      type: 'modelMetadataEvent',
      usage: {
        inputTokens: usage.input,
        outputTokens: usage.output,
        totalTokens: usage.input + usage.output,
      },
      metrics: { latencyMs: 5 },
    };
  }
}

/** An AWS SDK-style service error: an `Error` with the exception's name and fault. */
export function awsError(name: string, fault: 'client' | 'server'): Error {
  const error = new Error(`${name} (test)`);
  error.name = name;
  Object.assign(error, { $fault: fault });
  return error;
}
