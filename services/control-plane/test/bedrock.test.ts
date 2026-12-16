import type {
  ConverseCommandInput,
  ConverseCommandOutput,
  ToolUseBlock,
} from '@aws-sdk/client-bedrock-runtime';
import { PlatformError } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import { BedrockModel, type Converse } from '../src/adapters/aws/bedrock.ts';
import type { ModelRequest } from '../src/ports/model.ts';

/** The Converse adapter against a scripted client: request shape, retry on throttling, fallback, failures. */

const MODELS = {
  extract: { modelId: 'primary-extract', fallbackModelId: 'fallback-extract' },
  agent: { modelId: 'primary-agent', fallbackModelId: 'fallback-agent' },
} as const;

const REQUEST: ModelRequest = {
  role: 'agent',
  purpose: 'draft-workflow',
  system: 'You draft workflow specs.',
  prompt: 'Check every manifest.',
  output: { name: 'workflow_spec', description: 'The spec.', schema: { type: 'object' } },
  maxTokens: 2_000,
};

function answer(input: ToolUseBlock['input']): ConverseCommandOutput {
  return {
    $metadata: {},
    output: {
      message: {
        role: 'assistant',
        content: [{ toolUse: { toolUseId: 't-1', name: 'workflow_spec', input } }],
      },
    },
    stopReason: 'tool_use',
    usage: { inputTokens: 120, outputTokens: 40, totalTokens: 160 },
    metrics: { latencyMs: 850 },
  };
}

function awsError(name: string): Error {
  const error = new Error(`${name} from the service`);
  error.name = name;
  return error;
}

function scripted(...steps: ((input: ConverseCommandInput) => ConverseCommandOutput | Error)[]) {
  const calls: ConverseCommandInput[] = [];
  const converse: Converse = async (input) => {
    calls.push(input);
    const step = steps[calls.length - 1];
    if (step === undefined) throw new Error('no scripted step left');
    const result = step(input);
    if (result instanceof Error) throw result;
    return result;
  };
  return { converse, calls };
}

const ATTEMPT_TIMEOUT = 60_000;

/**
 * Backoff pauses pass at once and are recorded. The per-attempt time-out waits until the attempt ends, unless
 * `timeOut` makes every attempt run out of time.
 */
function model(converse: Converse, usage: unknown[] = [], timeOut = false) {
  const sleeps: number[] = [];
  return {
    sleeps,
    model: new BedrockModel({
      converse,
      models: MODELS,
      clock: { now: () => new Date('2026-12-13T10:00:00Z') },
      sleep: (ms, signal) => {
        if (ms < ATTEMPT_TIMEOUT || timeOut) {
          if (ms < ATTEMPT_TIMEOUT) sleeps.push(ms);
          return Promise.resolve();
        }
        return new Promise((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
      },
      random: () => 0.5,
      onUsage: (entry) => usage.push(entry),
    }),
  };
}

describe('the Bedrock model adapter', () => {
  it('forces the answer through the output tool and returns its input with usage', async () => {
    const { converse, calls } = scripted(() => answer({ name: 'manifest-check' }));
    const usage: unknown[] = [];
    const response = await model(converse, usage).model.generate(REQUEST);
    expect(response).toEqual({
      output: { name: 'manifest-check' },
      modelId: 'primary-agent',
      fallback: false,
      inputTokens: 120,
      outputTokens: 40,
      latencyMs: 850,
    });
    expect(calls[0]?.modelId).toBe('primary-agent');
    expect(calls[0]?.toolConfig?.toolChoice).toEqual({ tool: { name: 'workflow_spec' } });
    expect(calls[0]?.toolConfig?.tools?.[0]?.toolSpec?.inputSchema).toEqual({ json: { type: 'object' } });
    expect(calls[0]?.inferenceConfig).toEqual({ maxTokens: 2_000, temperature: 0 });
    expect(usage).toEqual([
      { modelId: 'primary-agent', purpose: 'draft-workflow', inputTokens: 120, outputTokens: 40 },
    ]);
  });

  it('retries throttling with backoff and answers from the primary model', async () => {
    const { converse, calls } = scripted(
      () => awsError('ThrottlingException'),
      () => answer({ ok: true }),
    );
    const { model: adapter, sleeps } = model(converse);
    const response = await adapter.generate(REQUEST);
    expect(response.modelId).toBe('primary-agent');
    expect(response.fallback).toBe(false);
    expect(calls).toHaveLength(2);
    expect(sleeps.length).toBe(1);
  });

  it('falls back to the fallback model after sustained throttling and says so', async () => {
    const { converse, calls } = scripted(
      () => awsError('ThrottlingException'),
      () => awsError('ThrottlingException'),
      () => awsError('ThrottlingException'),
      () => answer({ ok: true }),
    );
    const response = await model(converse).model.generate(REQUEST);
    expect(calls.map((call) => call.modelId)).toEqual([
      'primary-agent',
      'primary-agent',
      'primary-agent',
      'fallback-agent',
    ]);
    expect(response.modelId).toBe('fallback-agent');
    expect(response.fallback).toBe(true);
  });

  it('times out a hanging attempt, retries it, then asks the fallback model', async () => {
    const calls: string[] = [];
    const converse: Converse = (input, signal) => {
      calls.push(input.modelId ?? '');
      if (input.modelId === 'fallback-agent') return Promise.resolve(answer({ ok: true }));
      return new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    };
    const response = await model(converse, [], true).model.generate(REQUEST);
    expect(calls).toEqual(['primary-agent', 'primary-agent', 'primary-agent', 'fallback-agent']);
    expect(response.fallback).toBe(true);
  });

  it('neither retries nor falls back on a request the model refuses as invalid', async () => {
    const { converse, calls } = scripted(() => awsError('ValidationException'));
    const failure = await model(converse)
      .model.generate(REQUEST)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PlatformError);
    expect(failure instanceof PlatformError ? failure.code : '').toBe('internal');
    expect(calls).toHaveLength(1);
  });

  it('reports an unavailable model when the fallback fails too, without the provider message', async () => {
    const { converse } = scripted(
      () => awsError('ServiceUnavailableException'),
      () => awsError('ServiceUnavailableException'),
      () => awsError('ServiceUnavailableException'),
      () => awsError('AccessDeniedException'),
    );
    const failure = await model(converse)
      .model.generate(REQUEST)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PlatformError);
    expect(failure instanceof PlatformError ? failure.message : '').not.toContain('from the service');
  });

  it('refuses an answer that is not the requested tool', async () => {
    const { converse } = scripted(() => ({
      $metadata: {},
      output: { message: { role: 'assistant', content: [{ text: 'Here is a spec.' }] } },
      stopReason: 'end_turn',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      metrics: { latencyMs: 100 },
    }));
    await expect(model(converse).model.generate(REQUEST)).rejects.toThrow(/gave no workflow_spec answer/);
  });
});
