import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { allRoutes } from '@bosun/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { errorCode, ok, request } from './support/api.ts';
import { assets, createHarness, type Harness } from './support/harness.ts';

/** The custom-policy path of TD-24 (D-010, D-019): drafted, checked, confirmed twice, soaked, enforced. */

let h: Harness;
const examples = join(assets.root, 'policies', 'custom-examples');

beforeAll(async () => {
  h = await createHarness();
}, 60_000);

afterAll(async () => {
  await h.close();
});

describe('a rule beyond the pack ceiling', () => {
  it('is blocked with a counterexample, labelled analysed, and never reaches an engine', async () => {
    h.ports.model
      .script('draft-custom-policy', {
        ruleClass: 'per_call',
        text: readFileSync(join(examples, 'reweigh-fee-up-to-5000.cedar'), 'utf8'),
        reading: 'Re-weigh fees up to EUR 5,000 may be posted without approval.',
      })
      .script('draft-custom-property', {
        text: `forbid (principal, action == AgentCore::Action::"tms___postCharge", resource == AgentCore::Gateway::"{{gatewayArn}}")
when { context.input.amountMinor > 500000 };`,
        reading: 'No fee above EUR 5,000 is ever posted.',
      });
    const drafted = allRoutes.draftCustomPolicy.response.parse(
      await ok(h, 'anna', 'draftCustomPolicy', {
        body: { sentence: 'Allow re-weigh fees up to EUR 5,000 per call.', tools: ['tms___postCharge'] },
      }),
    );
    const pipeline = drafted.pipeline;
    expect(pipeline.state).toBe('blocked');
    expect(pipeline.assurance).toBe('analysed');
    expect(pipeline.boundedCheck).toMatchObject({ proven: false, withinCeiling: false });
    const counterexample = pipeline.boundedCheck?.counterexample;
    expect(counterexample).toMatchObject({ check: 'within_ceiling', tool: 'tms___postCharge', lane: 'step' });
    const amount = counterexample?.input.amountMinor;
    expect(typeof amount === 'number' && amount > 100_000 && amount <= 500_000).toBe(true);
    expect(counterexample?.explanation).toContain('ceiling');
    // No replay of a rule that failed its checks, and nothing on an engine.
    expect(pipeline.replayReport).toBeUndefined();
    expect([...h.ports.policyAdmin.policies.keys()]).toEqual([]);

    const confirm = await request(h, 'anna', 'confirmCustomPolicy', {
      params: { pipelineId: pipeline.pipelineId },
      body: { policyReadingConfirmed: true, propertyReadingConfirmed: true },
    });
    expect(confirm.statusCode).toBe(409);
    expect([...h.ports.policyAdmin.policies.keys()]).toEqual([]);
  }, 120_000);
});

describe('a rule within the ceiling', () => {
  let pipelineId = '';

  it('passes its checks and waits for both readings to be confirmed', async () => {
    h.ports.model
      .script('draft-custom-policy', {
        ruleClass: 'per_call',
        text: readFileSync(join(examples, 'lower-weight-needs-approval.cedar'), 'utf8'),
        reading:
          'A weight correction that lowers the declared weight is refused unless a person approved it.',
      })
      .script('draft-custom-property', {
        text: readFileSync(join(examples, 'lower-weight-needs-approval.property.cedar'), 'utf8'),
        reading: 'No correction below the declared weight is ever allowed outside the approved lane.',
      });
    const drafted = allRoutes.draftCustomPolicy.response.parse(
      await ok(h, 'anna', 'draftCustomPolicy', {
        body: {
          sentence: 'A weight correction that lowers the declared weight needs approval.',
          tools: ['tms___correctWeight'],
        },
      }),
    );
    pipelineId = drafted.pipeline.pipelineId;
    expect(drafted.pipeline).toMatchObject({ state: 'awaiting_confirmation', assurance: 'analysed' });
    expect(drafted.pipeline.boundedCheck).toMatchObject({
      proven: false,
      withinCeiling: true,
      hasProperty: true,
    });
    expect(drafted.pipeline.replayReport).toMatchObject({ synthetic: true, source: 'pack_fixtures' });
    // The two drafts came from two calls, and the second did not see the first's answer.
    const [policyCall, propertyCall] = h.ports.model.calls.slice(-2);
    expect(propertyCall?.prompt).not.toContain(policyCall === undefined ? 'x' : 'forbid');
  }, 120_000);

  it('applies nothing until both readings are confirmed', async () => {
    const one = await request(h, 'anna', 'confirmCustomPolicy', {
      params: { pipelineId },
      body: { policyReadingConfirmed: true, propertyReadingConfirmed: false },
    });
    expect(one.statusCode).toBe(400);
    expect(errorCode(one)).toBe('validation');
    expect([...h.ports.policyAdmin.policies.keys()]).toEqual([]);

    const confirmed = allRoutes.confirmCustomPolicy.response.parse(
      await ok(h, 'anna', 'confirmCustomPolicy', {
        params: { pipelineId },
        body: { policyReadingConfirmed: true, propertyReadingConfirmed: true },
      }),
    );
    const policyId = confirmed.pipeline.policyId ?? '';
    // Confirmed: on the test engine, in log-only mode for the soak.
    const onEngine = h.ports.policyAdmin.policies.get(`hanse/test/${policyId}`);
    expect(onEngine?.mode).toBe('LOG_ONLY');
    expect(h.ports.policyAdmin.names('hanse', 'prod')).not.toContain(policyId);

    const toProd = await request(h, 'anna', 'setPolicyActivation', {
      params: { policyId },
      body: { environment: 'prod', mode: 'ENFORCE' },
    });
    expect(toProd.statusCode).toBe(409);

    const enforced = allRoutes.setPolicyActivation.response.parse(
      await ok(h, 'anna', 'setPolicyActivation', {
        params: { policyId },
        body: { environment: 'test', mode: 'ENFORCE' },
      }),
    );
    expect(enforced.policy.assurance).toBe('analysed');
    expect(h.ports.policyAdmin.policies.get(`hanse/test/${policyId}`)?.mode).toBe('ENFORCE');
  }, 120_000);

  it('is not something a junior operator may do', async () => {
    const response = await request(h, 'dev', 'draftCustomPolicy', {
      body: { sentence: 'Anything goes.', tools: ['tms___postCharge'] },
    });
    expect(response.statusCode).toBe(403);
  });
});
