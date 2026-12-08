import {
  BedrockRuntimeClient,
  ConverseCommand,
  type ContentBlock,
  type ConverseCommandInput,
  type Message,
  type Tool,
} from '@aws-sdk/client-bedrock-runtime';
import { ProviderError, type ModelCatalogEntry, type ModelProvider, type ModelRequest, type ProviderResult } from '@platform/core';

/**
 * Amazon Bedrock adapter using the provider-neutral Converse API (tool use included).
 * Only this file knows Bedrock request shapes. When Amazon Bedrock Gateway reaches GA it can be added as
 * another adapter (it accepts Anthropic/OpenAI SDK calls) without touching the harness or the gateway.
 * Not exercised by the automated tests (no AWS credentials in CI); request mapping is unit-tested separately.
 */
export function toConverseInput(modelId: string, req: ModelRequest): ConverseCommandInput {
  const messages: Message[] = req.messages.map((m) => ({
    role: m.role,
    content: m.content.map((p): ContentBlock => {
      switch (p.type) {
        case 'text':
          return { text: p.text };
        case 'tool_call':
          return { toolUse: { toolUseId: p.id, name: p.name, input: p.input as never } };
        case 'tool_result':
          return {
            toolResult: {
              toolUseId: p.id,
              content: [{ json: (p.content ?? {}) as never }],
              status: p.isError ? 'error' : 'success',
            },
          };
      }
    }),
  }));
  const tools: Tool[] | undefined = req.tools?.length
    ? req.tools.map((t) => ({ toolSpec: { name: t.name, description: t.description.slice(0, 500) || t.name, inputSchema: { json: t.inputSchema as never } } }))
    : undefined;
  return {
    modelId,
    system: [{ text: req.system }],
    messages,
    inferenceConfig: { maxTokens: req.maxOutputTokens ?? 2048, temperature: req.temperature ?? 0.2 },
    ...(tools ? { toolConfig: { tools } } : {}),
  };
}

export class BedrockProvider implements ModelProvider {
  readonly id = 'bedrock';
  constructor(private readonly client = new BedrockRuntimeClient({})) {}

  async invoke(modelId: string, req: ModelRequest, opts?: { signal?: AbortSignal }): Promise<ProviderResult> {
    try {
      const res = await this.client.send(new ConverseCommand(toConverseInput(modelId, req)), { abortSignal: opts?.signal });
      const blocks = res.output?.message?.content ?? [];
      return {
        text: blocks.map((b) => b.text ?? '').join(''),
        toolCalls: blocks
          .filter((b) => b.toolUse)
          .map((b) => ({ id: b.toolUse!.toolUseId!, name: b.toolUse!.name!, input: b.toolUse!.input })),
        stopReason: res.stopReason === 'tool_use' ? 'tool_use' : res.stopReason === 'max_tokens' ? 'max_tokens' : 'end',
        usage: { inputTokens: res.usage?.inputTokens ?? 0, outputTokens: res.usage?.outputTokens ?? 0 },
      };
    } catch (e) {
      const name = (e as { name?: string }).name ?? '';
      if (opts?.signal?.aborted) throw new ProviderError('aborted after gateway timeout', true, 'timeout');
      if (/Throttling|TooManyRequests/.test(name)) throw new ProviderError(name, true, 'throttled');
      if (/ServiceUnavailable|InternalServer|ModelNotReady|ModelTimeout/.test(name)) throw new ProviderError(name, true, 'unavailable');
      if (/AccessDenied|Unrecognized/.test(name)) throw new ProviderError(name, false, 'auth');
      if (/Validation|ResourceNotFound/.test(name)) throw new ProviderError(`${name}: ${(e as Error).message}`, false, 'invalid_request');
      throw new ProviderError((e as Error).message, true, 'unavailable');
    }
  }
}

/** Model catalog is configuration. Prices are illustrative inputs for cost attribution, not a price list. */
export function modelCatalog(env: NodeJS.ProcessEnv = process.env): ModelCatalogEntry[] {
  if (env.MODEL_PROVIDER === 'bedrock') {
    return [
      { id: env.BEDROCK_SMALL_MODEL_ID ?? 'amazon.nova-micro-v1:0', provider: 'bedrock', tier: 'small', family: 'nova', inputPerMTok: 0.035, outputPerMTok: 0.14 },
      { id: env.BEDROCK_LARGE_MODEL_ID ?? 'amazon.nova-pro-v1:0', provider: 'bedrock', tier: 'large', family: 'nova', inputPerMTok: 0.8, outputPerMTok: 3.2 },
    ];
  }
  return [
    { id: 'demo-small', provider: 'demo', tier: 'small', family: 'demo', inputPerMTok: 0.25, outputPerMTok: 1.25 },
    { id: 'demo-large', provider: 'demo', tier: 'large', family: 'demo', inputPerMTok: 3, outputPerMTok: 15 },
  ];
}
