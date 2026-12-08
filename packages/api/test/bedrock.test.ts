import { describe, expect, it } from 'vitest';
import { ProviderError, type ModelRequest } from '@platform/core';
import { BedrockProvider, modelCatalog, toConverseInput } from '../src/models/bedrock';

const req: ModelRequest = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  task: 'agent',
  tier: 'small',
  system: 'You are careful.',
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'Check HF-SEA-10023' }] },
    { role: 'assistant', content: [{ type: 'tool_call', id: 't1', name: 'tms__get_shipment', input: { shipmentRef: 'HF-SEA-10023' } }] },
    { role: 'user', content: [{ type: 'tool_result', id: 't1', content: { status: 'denied', reason: 'x' }, isError: true }] },
  ],
  tools: [{ name: 'tms__get_shipment', description: 'Look up', inputSchema: { type: 'object' } }],
  attribution: {},
};

describe('Amazon Bedrock adapter (Converse API mapping; no AWS call)', () => {
  it('maps messages, tool calls, tool results and tool specs', () => {
    const input = toConverseInput('amazon.nova-micro-v1:0', req);
    expect(input.modelId).toBe('amazon.nova-micro-v1:0');
    expect(input.system).toEqual([{ text: 'You are careful.' }]);
    expect(input.messages![1].content![0]).toEqual({ toolUse: { toolUseId: 't1', name: 'tms__get_shipment', input: { shipmentRef: 'HF-SEA-10023' } } });
    expect(input.messages![2].content![0].toolResult).toMatchObject({ toolUseId: 't1', status: 'error' });
    expect(input.toolConfig!.tools![0].toolSpec!.name).toBe('tms__get_shipment');
  });

  it('parses tool use responses and classifies errors as retryable or not', async () => {
    const ok = new BedrockProvider({
      send: async () => ({
        output: { message: { role: 'assistant', content: [{ text: 'Looking it up.' }, { toolUse: { toolUseId: 'x', name: 'tms__get_shipment', input: { shipmentRef: 'A' } } }] } },
        stopReason: 'tool_use',
        usage: { inputTokens: 10, outputTokens: 5 },
      }),
    } as never);
    const res = await ok.invoke('m', req);
    expect(res).toMatchObject({ text: 'Looking it up.', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 5 } });
    expect(res.toolCalls[0]).toEqual({ id: 'x', name: 'tms__get_shipment', input: { shipmentRef: 'A' } });

    const fail = (name: string) => new BedrockProvider({ send: async () => Promise.reject(Object.assign(new Error(name), { name })) } as never);
    await expect(fail('ThrottlingException').invoke('m', req)).rejects.toMatchObject({ retryable: true, kind: 'throttled' });
    await expect(fail('ValidationException').invoke('m', req)).rejects.toMatchObject({ retryable: false });
    await expect(fail('AccessDeniedException').invoke('m', req)).rejects.toBeInstanceOf(ProviderError);
  });

  it('model catalog is configuration', () => {
    expect(modelCatalog({ MODEL_PROVIDER: 'bedrock', BEDROCK_SMALL_MODEL_ID: 'eu.amazon.nova-lite-v1:0' })[0].id).toBe('eu.amazon.nova-lite-v1:0');
    expect(modelCatalog({}).map((m) => m.provider)).toEqual(['demo', 'demo']);
  });
});
