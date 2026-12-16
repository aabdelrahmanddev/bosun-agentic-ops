import { setTimeout as sleepFor } from 'node:timers/promises';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { describe, expect, it } from 'vitest';
import { BedrockModel, converseWith } from '../src/adapters/aws/bedrock.ts';

/**
 * One real Converse call through the adapter. Needs AWS credentials, `AWS_REGION` and the model ids of the stage
 * (`MODEL_AGENT_ID`, `MODEL_AGENT_FALLBACK_ID`); skipped unless `BOSUN_INTEGRATION=1`.
 */
const enabled = process.env.BOSUN_INTEGRATION === '1';

describe.skipIf(!enabled)(
  'Bedrock Converse (integration: runs only with BOSUN_INTEGRATION=1; needs AWS credentials, AWS_REGION, MODEL_AGENT_ID and MODEL_AGENT_FALLBACK_ID)',
  () => {
    it('answers through the forced output tool', async () => {
      const binding = {
        modelId: process.env.MODEL_AGENT_ID ?? '',
        fallbackModelId: process.env.MODEL_AGENT_FALLBACK_ID ?? '',
      };
      const adapter = new BedrockModel({
        converse: converseWith(
          new BedrockRuntimeClient({ region: process.env.AWS_REGION ?? 'eu-central-1', maxAttempts: 1 }),
        ),
        models: { agent: binding, extract: binding },
        clock: { now: () => new Date() },
        sleep: (ms, signal) => sleepFor(ms, undefined, signal === undefined ? {} : { signal }),
        random: Math.random,
      });
      const response = await adapter.generate({
        role: 'agent',
        purpose: 'integration-check',
        system: 'Answer with the tool only.',
        prompt: 'What is two plus two?',
        output: {
          name: 'sum',
          description: 'The sum.',
          schema: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'] },
        },
        maxTokens: 200,
      });
      expect(response.output).toEqual({ value: 4 });
      expect([binding.modelId, binding.fallbackModelId]).toContain(response.modelId);
    }, 120_000);
  },
);
