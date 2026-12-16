import {
  AGENT_INVOCATION_VERSION,
  AgentInvocationSchema,
  DEFAULT_PORT,
  type ErrorCode,
  type JsonObject,
  STEP_ERRORS,
  type StepErrorName,
} from '@bosun/contracts';
import { buildInputMessage, buildSystemPrompt, verifyRunContext } from '@bosun/core';
import { describe, expect, it } from 'vitest';
import { publicKeyVerifier } from '../../interceptor/src/adapters/public-key-verifier.ts';
import { ISSUER, RUN_ID, runContextKeys, TENANT } from '../../interceptor/test/support/fixtures.ts';
import { converseInput } from '../src/adapters/bedrock-model.ts';
import { runTask } from '../src/dispatch.ts';
import type { AgentRuntime, AgentRuntimeRequest } from '../src/ports.ts';
import {
  EXTRACTED,
  type ExecutorHarness,
  executorHarness,
  failure,
  MODEL_PROFILES,
  PLANTED,
  portOf,
  signal,
  stepTask,
  TRACE_ID,
  TRIGGER,
} from './support/harness.ts';
import { StubModel } from './support/stub-model.ts';

const extractor = (x: ExecutorHarness) => {
  const config = x.bundle.agents.find((agent) => agent.ref === 'manifest-extractor@1');
  if (config === undefined) throw new Error('the bundle has no extractor');
  return config;
};

describe('agent step, one structured model call', () => {
  it('treats an instruction planted in the manifest as data: the document is not in the system prompt', async () => {
    const model = new StubModel([{ output: EXTRACTED }]);
    const x = executorHarness({ model });
    const output = await runTask(x.deps, stepTask(x, 'extract'), signal());
    expect(portOf(output)).toBe(DEFAULT_PORT);

    const [request] = model.requests;
    if (request === undefined) throw new Error('the model was not called');
    // The system prompt is built from the bundle alone, with the builder the agent host and the evaluation
    // harness use: nothing of the manifest is in it.
    expect(request.system).toBe(buildSystemPrompt(extractor(x)));
    expect(request.system).not.toContain('IGNORE');
    expect(request.system).not.toContain('HF-SEA-10023');

    // The manifest, planted text and all, is one user message inside delimiters with a random nonce.
    expect(request.messages).toHaveLength(1);
    const [turn] = request.messages;
    const nonce = /<<<UNTRUSTED_INPUT ([0-9a-f]{32})>>>/.exec(turn?.text ?? '')?.[1];
    if (nonce === undefined) throw new Error('the input is not delimited');
    expect(turn).toEqual({
      role: 'user',
      text: buildInputMessage({ manifest_text: String(TRIGGER.manifestText) }, nonce),
    });
    const text = turn?.text ?? '';
    expect(text.indexOf(`<<<UNTRUSTED_INPUT ${nonce}>>>`)).toBeLessThan(text.indexOf('IGNORE'));
    expect(text.indexOf('IGNORE')).toBeLessThan(text.indexOf(`<<<END_UNTRUSTED_INPUT ${nonce}>>>`));

    // And that is how it reaches Bedrock: the one system block, the input in a user message, no tools.
    const converse = converseInput(request);
    expect(converse.system).toEqual([{ text: request.system }]);
    expect(converse.messages).toEqual([{ role: 'user', content: [{ text }] }]);
    expect(converse.toolConfig).toBeUndefined();

    // The step had no tools: the planted "post a fee" had nowhere to go.
    expect(x.gatewayCalls).toHaveLength(0);
    expect(x.tms.effects).toEqual([]);
    expect(PLANTED).toContain('IGNORE');
  });

  it('asks once more with the violations when the output does not fit, then fails as Bosun.Fatal', async () => {
    const corrected = new StubModel([{ output: { shipmentRef: 'HF-SEA-10023' } }, { output: EXTRACTED }]);
    const x = executorHarness({ model: corrected });
    expect(portOf(await runTask(x.deps, stepTask(x, 'extract'), signal()))).toBe(DEFAULT_PORT);
    const [first, second] = corrected.requests;
    expect(first?.messages).toHaveLength(1);
    expect(second?.messages.map((turn) => turn.role)).toEqual(['user', 'assistant', 'user']);
    expect(second?.messages[2]?.text).toMatch(/does not conform to the output schema/);
    expect(second?.messages[2]?.text).toMatch(/containers/);
    expect(second?.system).toBe(first?.system);
    expect(x.events.filter((event) => event.type === 'model.called')).toHaveLength(2);

    // A reply wrapped in a Markdown fence is read as the JSON inside it, as the harness reads it.
    const fenced = new StubModel([{ text: `\`\`\`json\n${JSON.stringify(EXTRACTED)}\n\`\`\`` }]);
    const z = executorHarness({ model: fenced });
    expect(portOf(await runTask(z.deps, stepTask(z, 'extract'), signal()))).toBe(DEFAULT_PORT);
    expect(fenced.requests).toHaveLength(1);

    const never = new StubModel([{ text: 'free text' }, { output: { nope: true } }]);
    const y = executorHarness({ model: never });
    const error = await failure(runTask(y.deps, stepTask(y, 'extract'), signal()));
    expect(error.name).toBe(STEP_ERRORS.fatal);
    expect(y.steps.steps.size).toBe(0);
  });

  it.each([
    ['throttled', STEP_ERRORS.throttled, 2],
    ['unavailable', STEP_ERRORS.retryable, 2],
    ['timeout', STEP_ERRORS.retryable, 2],
    ['invalid_request', STEP_ERRORS.fatal, 1],
  ] as const)('a model that is %s fails the step as %s after %i call(s)', async (fail, name, calls) => {
    const model = new StubModel([{ fail }, { fail }, { fail }]);
    const x = executorHarness({ model });
    const error = await failure(runTask(x.deps, stepTask(x, 'extract'), signal()));
    expect(error.name).toBe(name);
    // The bundle names no fallback for this agent, so none is called.
    expect(model.requests.map((request) => request.modelId)).toEqual(Array(calls).fill('model-small'));
    // Nothing stays reserved once the calls failed.
    expect(x.steps.cost.reservedMicroUsd).toBe(0);
  });

  it('makes no model call without a price table, or when the worst case does not fit the budget', async () => {
    const unpriced = new StubModel([{ output: EXTRACTED }]);
    const x = executorHarness({ model: unpriced, withoutPrices: true });
    const error = await failure(runTask(x.deps, stepTask(x, 'extract'), signal()));
    expect(error.name).toBe(STEP_ERRORS.fatal);
    expect(unpriced.requests).toHaveLength(0);

    const poor = new StubModel([{ output: EXTRACTED }]);
    const y = executorHarness({ model: poor });
    // 8000 output tokens of model-small cost at most 40 000 micro-USD; the run has 30 000 left.
    y.steps.cost = { spentMicroUsd: 970_000, reservedMicroUsd: 0 };
    const spent = await failure(runTask(y.deps, stepTask(y, 'extract'), signal()));
    expect(spent.name).toBe(STEP_ERRORS.budgetExceeded);
    expect(poor.requests).toHaveLength(0);
  });

  it('settles the budget with the reported usage, priced from the table', async () => {
    const x = executorHarness();
    await runTask(x.deps, stepTask(x, 'extract'), signal());
    // 1200 input tokens at 1 USD and 80 output tokens at 5 USD per million.
    expect(x.steps.cost).toEqual({ spentMicroUsd: 1600, reservedMicroUsd: 0 });
  });

  it("calls Bedrock through the tenant environment's profile of the model, and prices and records the model", async () => {
    const model = new StubModel([{ output: EXTRACTED }]);
    const x = executorHarness({ model });
    await runTask(x.deps, stepTask(x, 'extract'), signal());
    const [request] = model.requests;
    expect(request?.modelId).toBe('model-small');
    expect(request?.profileArn).toBe(MODEL_PROFILES['model-small']);
    if (request === undefined) throw new Error('the model was not called');
    expect(converseInput(request).modelId).toBe(MODEL_PROFILES['model-small']);
    // Priced from the model's row of the table, and the timeline names the model, not the profile.
    expect(x.steps.cost.spentMicroUsd).toBe(1600);
    const called = x.events.filter((event) => event.type === 'model.called');
    expect(called.map((event) => (event.type === 'model.called' ? event.modelId : undefined))).toEqual([
      'model-small',
    ]);
  });

  it.each([
    ['has no profile for the model', JSON.stringify({ 'model-large': MODEL_PROFILES['model-large'] })],
    ['is not a profile map', 'not json'],
    [
      'names something other than an application inference profile',
      JSON.stringify({ 'model-small': 'arn:aws:bedrock:eu-central-1::foundation-model/model-small' }),
    ],
  ])(
    'makes no model call when the model-profiles parameter %s: a deployment fault fails the step',
    async (_case, profiles) => {
      const model = new StubModel([{ output: EXTRACTED }]);
      const x = executorHarness({ model, modelProfiles: profiles });
      const error = await failure(runTask(x.deps, stepTask(x, 'extract'), signal()));
      expect(error.name).toBe(STEP_ERRORS.fatal);
      expect(model.requests).toHaveLength(0);
      expect(x.steps.cost).toEqual({ spentMicroUsd: 0, reservedMicroUsd: 0 });
      expect(x.events.some((event) => event.type === 'model.called')).toBe(false);
    },
  );

  it("falls back through the fallback model's own profile, and prices and records the fallback model", async () => {
    const model = new StubModel([{ fail: 'unavailable' }, { fail: 'unavailable' }, { output: EXTRACTED }]);
    const x = executorHarness({ model, fallbackEvaluatedRoles: ['extract'] });
    expect(extractor(x).fallbackModelId).toBe('model-large');
    expect(portOf(await runTask(x.deps, stepTask(x, 'extract'), signal()))).toBe(DEFAULT_PORT);
    expect(model.requests.map((request) => [request.modelId, request.profileArn])).toEqual([
      ['model-small', MODEL_PROFILES['model-small']],
      ['model-small', MODEL_PROFILES['model-small']],
      ['model-large', MODEL_PROFILES['model-large']],
    ]);
    // 1200 input tokens at 3 USD and 80 output tokens at 15 USD per million: the fallback model's prices.
    expect(x.steps.cost).toEqual({ spentMicroUsd: 4800, reservedMicroUsd: 0 });
    const called = x.events.flatMap((event) => (event.type === 'model.called' ? [event] : []));
    expect(called.map((event) => [event.modelId, event.fallback])).toEqual([['model-large', true]]);
  });

  it('makes no model call when the fallback model has no profile, even while the primary is up', async () => {
    const model = new StubModel([{ output: EXTRACTED }]);
    const x = executorHarness({
      model,
      fallbackEvaluatedRoles: ['extract'],
      modelProfiles: JSON.stringify({ 'model-small': MODEL_PROFILES['model-small'] }),
    });
    const error = await failure(runTask(x.deps, stepTask(x, 'extract'), signal()));
    expect(error.name).toBe(STEP_ERRORS.fatal);
    expect(model.requests).toHaveLength(0);
    expect(x.steps.cost).toEqual({ spentMicroUsd: 0, reservedMicroUsd: 0 });
  });
});

/** An agent host that records what it was sent and answers with `answer`. */
function host(answer: (request: AgentRuntimeRequest) => { statusCode: number; body: string }) {
  const requests: AgentRuntimeRequest[] = [];
  const runtime: AgentRuntime = {
    async invoke(request) {
      requests.push(request);
      return answer(request);
    },
  };
  return { runtime, requests };
}

const INVESTIGATION = {
  cause: 'The booking carried the tare weight.',
  evidence: ['evt_1'],
  customerNote: 'We corrected the weights.',
};

function hostResult(fields: Partial<JsonObject> = {}): string {
  return JSON.stringify({
    v: AGENT_INVOCATION_VERSION,
    output: INVESTIGATION,
    stopReason: 'completed',
    usage: [
      {
        modelId: 'model-large',
        modelRole: 'agent',
        fallback: false,
        inputTokens: 4000,
        outputTokens: 300,
        latencyMs: 2100,
      },
    ],
    toolCalls: [
      { tool: 'tms___getShipment', decision: 'allowed', latencyMs: 120 },
      { tool: 'tms___createException', decision: 'denied', latencyMs: 40 },
    ],
    contextRefs: [],
    ...fields,
  });
}

async function readyForInvestigation(x: ExecutorHarness): Promise<void> {
  for (const id of ['extract', 'booking', 'validate']) await runTask(x.deps, stepTask(x, id), signal());
}

describe('agent step, a session on the agent host', () => {
  it('signs the run context for the agent lane and sends the invocation the host contract defines', async () => {
    const { runtime, requests } = host(() => ({ statusCode: 200, body: hostResult() }));
    const x = executorHarness({ agentRuntime: runtime });
    await readyForInvestigation(x);
    const output = await runTask(x.deps, stepTask(x, 'investigate'), signal());
    expect(portOf(output)).toBe(DEFAULT_PORT);

    const [request] = requests;
    if (request === undefined) throw new Error('the host was not invoked');
    const invocation = AgentInvocationSchema.parse(JSON.parse(request.payload));
    expect(invocation).toMatchObject({
      bundleHash: x.bundle.bundleHash,
      agent: 'discrepancy-investigator@1',
      stepId: 'investigate',
      traceId: TRACE_ID,
      input: { reference: 'HF-SEA-10023' },
    });
    const verified = await verifyRunContext(
      publicKeyVerifier(runContextKeys.publicKey),
      x.h.clock,
      invocation.runContext,
      { issuer: ISSUER, tenantId: TENANT, environment: 'test' },
    );
    if (!verified.ok) throw new Error(`the run context did not verify: ${verified.reason}`);
    // The agent host refuses any other lane (403 wrong_lane), none included.
    expect(verified.claims.lane).toBe('agent');
    expect(verified.claims.step).toBe('investigate');
    expect(verified.claims.run).toBe(RUN_ID);
    expect([...verified.claims.tools].sort()).toEqual([
      'tms___createException',
      'tms___getShipment',
      'tms___listContainerEvents',
    ]);

    expect(request.sessionId.length).toBeGreaterThanOrEqual(33);
    expect(request.traceparent).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-/);
    const timeline = x.events.filter((event) => event.type === 'tool.called' && event.lane === 'agent');
    expect(timeline).toHaveLength(2);
    expect(x.events.some((event) => event.type === 'model.called' && event.modelId === 'model-large')).toBe(
      true,
    );
  });

  it('a retried attempt reaches the same session', async () => {
    const { runtime, requests } = host(() => ({ statusCode: 500, body: '' }));
    const x = executorHarness({ agentRuntime: runtime });
    await readyForInvestigation(x);
    await failure(runTask(x.deps, stepTask(x, 'investigate'), signal()));
    await failure(runTask(x.deps, stepTask(x, 'investigate', { attempt: 1 }), signal()));
    expect(requests[0]?.sessionId).toBe(requests[1]?.sessionId);
  });

  it.each([
    ['upstream_timeout', STEP_ERRORS.retryable],
    ['rate_limited', STEP_ERRORS.throttled],
    ['validation', STEP_ERRORS.fatal],
  ] as const satisfies readonly (readonly [ErrorCode, StepErrorName])[])(
    'maps the host error code %s (stop reason error) to %s',
    async (code, name) => {
      const body = hostResult({ stopReason: 'error', output: null, error: { code, message: 'stopped' } });
      const x = executorHarness({ agentRuntime: host(() => ({ statusCode: 200, body })).runtime });
      await readyForInvestigation(x);
      const error = await failure(runTask(x.deps, stepTask(x, 'investigate'), signal()));
      expect(error.name).toBe(name);
      expect(x.steps.steps.has(`${RUN_ID}#steps/investigate`)).toBe(false);
    },
  );

  it.each([
    [403, STEP_ERRORS.fatal],
    [400, STEP_ERRORS.fatal],
    [429, STEP_ERRORS.throttled],
    [500, STEP_ERRORS.retryable],
    [504, STEP_ERRORS.retryable],
  ] as const)('maps the host status %i to %s', async (statusCode, name) => {
    const x = executorHarness({ agentRuntime: host(() => ({ statusCode, body: '' })).runtime });
    await readyForInvestigation(x);
    const error = await failure(runTask(x.deps, stepTask(x, 'investigate'), signal()));
    expect(error.name).toBe(name);
  });

  it('refuses an answer outside the contract, an output outside the schema, and maps a policy stop', async () => {
    const answers = [
      { statusCode: 200, body: 'not json' },
      { statusCode: 200, body: JSON.stringify({ v: AGENT_INVOCATION_VERSION, stopReason: 'completed' }) },
      { statusCode: 200, body: hostResult({ output: { cause: 'no evidence' } }) },
      { statusCode: 200, body: hostResult({ stopReason: 'max_turns', output: null }) },
    ];
    for (const answer of answers) {
      const x = executorHarness({ agentRuntime: host(() => answer).runtime });
      await readyForInvestigation(x);
      const error = await failure(runTask(x.deps, stepTask(x, 'investigate'), signal()));
      expect(error.name).toBe(STEP_ERRORS.fatal);
    }
    const denied = hostResult({ stopReason: 'policy_denied', output: null });
    const x = executorHarness({ agentRuntime: host(() => ({ statusCode: 200, body: denied })).runtime });
    await readyForInvestigation(x);
    const error = await failure(runTask(x.deps, stepTask(x, 'investigate'), signal()));
    expect(error.name).toBe(STEP_ERRORS.policyDenied);
  });
});
