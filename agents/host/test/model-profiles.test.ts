import { BedrockModel } from '@strands-agents/sdk';
import { describe, expect, it } from 'vitest';
import { createBedrockModel } from '../src/model.ts';
import {
  agentConfig,
  createTestHost,
  FALLBACK_MODEL,
  FALLBACK_PROFILE,
  PRIMARY_MODEL,
  PRIMARY_PROFILE,
  VALID_OUTPUT,
} from './support/harness.ts';
import { awsError } from './support/scripted-model.ts';

/**
 * Every model call of the host goes to the tenant environment's application inference profile of its model, so
 * Bedrock attributes the usage to the tenant (§5.3). The usage the host reports stays keyed by the model id.
 */

const done = { text: JSON.stringify(VALID_OUTPUT) };
const withFallback = agentConfig({ fallbackModelId: FALLBACK_MODEL });

describe('model calls through the application inference profiles', () => {
  it('calls the primary model through its profile and reports the usage under the model id', async () => {
    const host = createTestHost();
    const result = await host.run();
    expect(result.stopReason).toBe('completed');
    expect(host.modelTargets).toEqual([{ modelId: PRIMARY_MODEL, profileArn: PRIMARY_PROFILE }]);
    expect(host.primary.requests).toHaveLength(1);
    expect(result.usage).toEqual([expect.objectContaining({ modelId: PRIMARY_MODEL, fallback: false })]);
  });

  it("falls back to the fallback model's own profile", async () => {
    const host = createTestHost({
      agent: withFallback,
      primary: [{ error: awsError('ServiceUnavailableException', 'server') }],
      fallback: [done],
    });
    const result = await host.run();
    expect(result.stopReason).toBe('completed');
    expect(host.modelTargets).toEqual([
      { modelId: PRIMARY_MODEL, profileArn: PRIMARY_PROFILE },
      { modelId: FALLBACK_MODEL, profileArn: FALLBACK_PROFILE },
    ]);
    expect(host.fallback.requests).toHaveLength(1);
    expect(result.usage).toEqual([expect.objectContaining({ modelId: FALLBACK_MODEL, fallback: true })]);
  });

  it.each([
    ['the primary', agentConfig(), { [FALLBACK_MODEL]: FALLBACK_PROFILE }],
    ['the fallback', withFallback, { [PRIMARY_MODEL]: PRIMARY_PROFILE }],
  ])(
    'fails closed as internal when no profile is deployed for %s: no gateway or model call',
    async (_which, agent, profiles) => {
      const host = createTestHost({
        agent,
        modelProfiles: profiles,
        primary: [{ toolUses: [{ name: 'tms___getShipment', input: { shipmentRef: 'HSE-1042' } }] }, done],
        fallback: [done],
      });
      const result = await host.run();
      expect(result.stopReason).toBe('error');
      expect(result.error?.code).toBe('internal');
      expect(host.modelTargets).toEqual([]);
      expect(host.primary.requests).toHaveLength(0);
      expect(host.fallback.requests).toHaveLength(0);
      expect(host.gateway.calls).toEqual([]);
      expect(host.counters.laneTokens).toBe(0);
    },
  );

  it('does not start with a profile map that is not one', async () => {
    expect(() => createTestHost({ modelProfiles: { [PRIMARY_MODEL]: 'us.vendor.model-1-0' } })).toThrow(
      /MODEL_PROFILES/,
    );
  });
});

describe('the Bedrock model of a profile', () => {
  // A model id the SDK has data for (its own documentation's example), not one of the platform's models.
  const KNOWN_MODEL = 'global.anthropic.claude-sonnet-4-6';
  const settings = { region: 'us-east-1', maxTokens: 4096, guardrail: undefined };

  it("is called with the profile ARN and keeps what the SDK knows about the profile's model", () => {
    const model = createBedrockModel({ modelId: KNOWN_MODEL, profileArn: PRIMARY_PROFILE }, settings);
    expect(model.getConfig().modelId).toBe(PRIMARY_PROFILE);
    const byModel = new BedrockModel({ modelId: KNOWN_MODEL, region: 'us-east-1', maxTokens: 4096 })
      .modelInfo;
    expect(model.modelInfo).toEqual(byModel);
    // Without that, a profile ARN would lose prompt caching and the context window of the model.
    const bare = new BedrockModel({ modelId: PRIMARY_PROFILE, region: 'us-east-1', maxTokens: 4096 })
      .modelInfo;
    expect(byModel.capabilities?.promptCaching).toBe('cachePoints');
    expect(bare.capabilities?.promptCaching).toBeUndefined();
  });
});
