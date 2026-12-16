import { BedrockAgentCoreControlClient, GetGatewayCommand } from '@aws-sdk/client-bedrock-agentcore-control';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { allRoutes, TenantIdSchema } from '@bosun/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentCoreAdmin } from '../src/adapters/aws/agentcore.ts';
import { PoolSessions } from '../src/adapters/aws/sessions.ts';
import { ok, request } from './support/api.ts';
import { createHarness, type Harness } from './support/harness.ts';

/**
 * D-026: a stack deploy that touches a gateway sends the template's `ENFORCE`, so the Govern screen reads each
 * environment's mode back from `GetGateway` and never from the registry's record of the last switch.
 */

const TARGET = { region: 'eu-central-1', stage: 'dev' as const, poolAccountId: '222222222222' };
const GATEWAY_ARN = 'arn:aws:bedrock-agentcore:eu-central-1:222222222222:gateway/bosun-dev-hanse-test-abc123';

describe('AgentCoreAdmin.getEnforcementMode', () => {
  function adminAnswering(gateway: Record<string, unknown>) {
    const credentials = { accessKeyId: 'test', secretAccessKey: 'test' };
    const control = new BedrockAgentCoreControlClient({ region: TARGET.region, credentials });
    const ssm = new SSMClient({ region: TARGET.region, credentials });
    const asked: string[] = [];
    vi.spyOn(ssm, 'send').mockImplementation((async (command: unknown) => {
      if (!(command instanceof GetParameterCommand)) throw new Error('unexpected command');
      return { Parameter: { Value: GATEWAY_ARN } };
    }) as never);
    vi.spyOn(control, 'send').mockImplementation((async (command: unknown) => {
      if (!(command instanceof GetGatewayCommand)) throw new Error('unexpected command');
      asked.push(command.input.gatewayIdentifier ?? '');
      return gateway;
    }) as never);
    return { admin: new AgentCoreAdmin(TARGET, new PoolSessions(TARGET), { control, ssm }), asked };
  }
  const scope = { tenantId: TenantIdSchema.parse('hanse'), environment: 'test' as const };

  it('returns the mode of the policy engine attached to the gateway', async () => {
    const { admin, asked } = adminAnswering({
      policyEngineConfiguration: { arn: 'arn:engine', mode: 'LOG_ONLY' },
    });
    expect(await admin.getEnforcementMode(scope)).toBe('LOG_ONLY');
    expect(asked).toEqual([GATEWAY_ARN]);
  });

  it('refuses to name a mode for a gateway without a policy engine', async () => {
    const { admin } = adminAnswering({ name: 'bosun-dev-hanse-test' });
    await expect(admin.getEnforcementMode(scope)).rejects.toMatchObject({ code: 'conflict' });
  });
});

describe('getEnforcementMode', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  }, 120_000);

  afterAll(async () => {
    await h.close();
  });

  async function modes() {
    return allRoutes.getEnforcementMode.response.parse(await ok(h, 'dev', 'getEnforcementMode')).environments;
  }

  it('shows the mode the gateway has, with who switched it while that is still the mode', async () => {
    expect((await modes()).map((state) => state.mode)).toEqual(['ENFORCE', 'ENFORCE']);
    const set = allRoutes.setEnforcementMode.response.parse(
      await ok(h, 'sam', 'setEnforcementMode', { body: { environment: 'test', mode: 'LOG_ONLY' } }),
    );
    expect(set).toMatchObject({
      environment: 'test',
      mode: 'LOG_ONLY',
      recordedMode: 'LOG_ONLY',
      recordedAt: h.clock.now().toISOString(),
      recordedBy: 'sub-sam',
      updatedAt: h.clock.now().toISOString(),
      updatedBy: 'sub-sam',
    });
    expect((await modes())[0]).toMatchObject({
      environment: 'test',
      mode: 'LOG_ONLY',
      recordedMode: 'LOG_ONLY',
      updatedBy: 'sub-sam',
    });
  });

  it('shows ENFORCE after a redeploy reset the gateway, crediting nobody with it, and who set the lost mode', async () => {
    // The registry still says Sam switched test to LOG_ONLY; the stack deploy put the gateway back.
    const setAt = h.clock.now().toISOString();
    h.clock.advance(60_000);
    h.ports.policyAdmin.modes.set('hanse/test', 'ENFORCE');
    const [test] = await modes();
    expect(test).toEqual({
      environment: 'test',
      mode: 'ENFORCE',
      recordedMode: 'LOG_ONLY',
      recordedAt: setAt,
      recordedBy: 'sub-sam',
    });
  });

  it('fails rather than fall back to the record when the gateway cannot be read', async () => {
    h.ports.policyAdmin.unreadable.add('hanse/prod');
    const response = await request(h, 'dev', 'getEnforcementMode');
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('ENFORCE');
    h.ports.policyAdmin.unreadable.delete('hanse/prod');
  });
});
