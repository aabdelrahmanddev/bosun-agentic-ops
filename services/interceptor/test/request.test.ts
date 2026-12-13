import { createHash } from 'node:crypto';
import { DERIVED_KEY_PATTERN, type JsonObject, JsonObjectSchema, ledgerEntrySortKey } from '@bosun/contracts';
import { actionHash, buildAction } from '@bosun/core';
import { describe, expect, it } from 'vitest';
import { runIntercepted } from '../src/invoke.ts';
import { interceptRequest, requestFailure } from '../src/request.ts';
import {
  approvalToken,
  CHARGE,
  descriptor,
  harness,
  keyPair,
  OTHER_RUN_ID,
  OTHER_STEP,
  OTHER_TENANT,
  requestEvent,
  runContext,
  STEP_KEY,
  TENANT,
  TMS_CONNECTION,
  tool,
} from './support/fixtures.ts';
import { errorOf, ledgerMetaOf, resultOf, viaGateway } from './support/gateway.ts';
import { FakeTms } from './support/tms.ts';

function forwardedArguments(output: Awaited<ReturnType<typeof interceptRequest>>): JsonObject {
  const body = output.mcp.transformedGatewayRequest?.body;
  if (body === undefined) throw new Error('not forwarded');
  return JsonObjectSchema.parse(JsonObjectSchema.parse(body.params).arguments);
}

describe('request interceptor: contract with the gateway', () => {
  it('lets a valid read through in the verified output shape, with the arguments unchanged', async () => {
    const h = harness();
    const token = await runContext(h.clock);
    const event = requestEvent('tms___getShipment', { reference: 'HF-SEA-10023' }, { runContext: token });
    const output = await interceptRequest(h.deps, event, new AbortController().signal);
    expect(output.interceptorOutputVersion).toBe('1.0');
    expect(output.mcp.transformedGatewayResponse).toBeUndefined();
    expect(output.mcp.transformedGatewayRequest?.body).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'tms___getShipment', arguments: { reference: 'HF-SEA-10023' } },
    });
  });

  it('accepts a body that arrives as a JSON string and header names in any case', async () => {
    const h = harness();
    const token = await runContext(h.clock);
    const event = requestEvent('tms___getShipment', { reference: 'HF-SEA-10023' }, { runContext: token });
    const mcp = JsonObjectSchema.parse(event.mcp);
    const request = JsonObjectSchema.parse(mcp.gatewayRequest);
    const shouted = Object.fromEntries(
      Object.entries(JsonObjectSchema.parse(request.headers)).map(([name, value]) => [
        name.toUpperCase(),
        value,
      ]),
    );
    const variant = {
      ...event,
      mcp: { ...mcp, gatewayRequest: { ...request, headers: shouted, body: JSON.stringify(request.body) } },
    };
    const output = await interceptRequest(h.deps, variant, new AbortController().signal);
    expect(output.mcp.transformedGatewayRequest).toBeDefined();
  });

  it('passes MCP methods other than tools/call through unchanged', async () => {
    const h = harness();
    for (const method of ['initialize', 'notifications/initialized', 'ping']) {
      const body = { jsonrpc: '2.0', id: 3, method };
      const output = await interceptRequest(
        h.deps,
        {
          interceptorInputVersion: '1.0',
          mcp: { gatewayRequest: { path: '/mcp', httpMethod: 'POST', body } },
        },
        new AbortController().signal,
      );
      expect(output.mcp.transformedGatewayRequest?.body).toEqual(body);
    }
  });

  it('refuses a tools/list made with an invalid run context, and lets one without a context through', async () => {
    const h = harness();
    const forged = keyPair('alias-attacker');
    const bad = await runContext(h.clock, { signer: forged.signer });
    const list = (headers: Record<string, string>) => ({
      interceptorInputVersion: '1.0',
      mcp: { gatewayRequest: { headers, body: { jsonrpc: '2.0', id: 2, method: 'tools/list' } } },
    });
    const refused = await interceptRequest(
      h.deps,
      list({ 'x-bosun-run-context': bad }),
      new AbortController().signal,
    );
    expect(refused.mcp.transformedGatewayResponse?.body).toMatchObject({ error: { code: -32001 } });
    const plain = await interceptRequest(h.deps, list({}), new AbortController().signal);
    expect(plain.mcp.transformedGatewayRequest).toBeDefined();
  });

  it('answers an event it does not understand with a refusal, never a pass', async () => {
    const h = harness();
    for (const event of [
      null,
      {},
      { interceptorInputVersion: '2.0', mcp: {} },
      { interceptorInputVersion: '1.0', mcp: { gatewayRequest: { body: 'not json' } } },
    ]) {
      const output = await interceptRequest(h.deps, event, new AbortController().signal);
      expect(output.mcp.transformedGatewayRequest).toBeUndefined();
      expect(output.mcp.transformedGatewayResponse?.body).toMatchObject({ result: { isError: true } });
    }
  });
});

describe('request interceptor: run context', () => {
  const refusedBy = async (
    options: Parameters<typeof runContext>[1],
    expected: string,
    code = 'unauthenticated',
  ) => {
    const h = harness();
    const token = await runContext(h.clock, options);
    const tms = new FakeTms();
    const call = await viaGateway(
      h,
      requestEvent('tms___getShipment', { reference: 'HF-SEA-10023' }, { runContext: token }),
      tms.target,
    );
    expect(call.dispatched).toBe(false);
    expect(tms.calls).toHaveLength(0);
    expect(errorOf(call)).toMatchObject({ code, reason: expected });
  };

  it('refuses a run context signed for another tenant', async () => {
    await refusedBy({ tenantId: OTHER_TENANT }, 'run_context.wrong_tenant');
  });

  it('refuses a run context signed for another environment', async () => {
    await refusedBy({ environment: 'prod' }, 'run_context.wrong_environment');
  });

  it('refuses an expired run context', async () => {
    const h = harness();
    const token = await runContext(h.clock, { ttlSeconds: 60 });
    h.clock.advanceSeconds(61);
    const call = await viaGateway(
      h,
      requestEvent('tms___getShipment', { reference: 'HF-SEA-10023' }, { runContext: token }),
      new FakeTms().target,
    );
    expect(errorOf(call)).toMatchObject({ code: 'unauthenticated', reason: 'run_context.expired' });
  });

  it('refuses a run context with a bad signature, and one signed by another key', async () => {
    const h = harness();
    const token = await runContext(h.clock);
    const [payload, kid, signature] = token.split('.');
    const flipped = `${payload}.${kid}.${signature?.startsWith('A') ? `B${signature.slice(1)}` : `A${signature?.slice(1)}`}`;
    const tampered = await viaGateway(
      h,
      requestEvent('tms___getShipment', { reference: 'HF-SEA-10023' }, { runContext: flipped }),
      new FakeTms().target,
    );
    expect(errorOf(tampered).code).toBe('unauthenticated');
    await refusedBy({ signer: keyPair('alias-bosun-dev-run-context').signer }, 'run_context.bad_signature');
  });

  it('refuses a context of another issuer, without a lane, or with a step or session header that does not match', async () => {
    await refusedBy({ issuer: 'bosun-prod' }, 'run_context.wrong_issuer');
    await refusedBy({ lane: undefined }, 'run_context.no_lane');
    const h = harness();
    const token = await runContext(h.clock);
    const wrongStep = await viaGateway(
      h,
      requestEvent(
        'tms___getShipment',
        { reference: 'HF-SEA-10023' },
        { runContext: token, stepId: OTHER_STEP },
      ),
      new FakeTms().target,
    );
    expect(errorOf(wrongStep).reason).toBe('run_context.step_mismatch');
    const wrongSession = await viaGateway(
      h,
      requestEvent(
        'tms___getShipment',
        { reference: 'HF-SEA-10023' },
        { runContext: token, sessionId: OTHER_RUN_ID },
      ),
      new FakeTms().target,
    );
    expect(errorOf(wrongSession).reason).toBe('run_context.session_mismatch');
    const missing = await viaGateway(
      h,
      requestEvent('tms___getShipment', { reference: 'HF-SEA-10023' }),
      new FakeTms().target,
    );
    expect(errorOf(missing).reason).toBe('run_context.missing');
  });

  it('refuses a call of a tool outside the step allow-list, and a write on the agent lane', async () => {
    const h = harness();
    const narrow = await runContext(h.clock, { tools: ['tms___getShipment'] });
    const outside = await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, { runContext: narrow, idempotencyKey: STEP_KEY }),
      new FakeTms().target,
    );
    expect(errorOf(outside)).toMatchObject({ code: 'forbidden', reason: 'call.tool_not_in_step' });
    const agent = await runContext(h.clock, { lane: 'agent' });
    const agentWrite = await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, { runContext: agent }),
      new FakeTms().target,
    );
    expect(errorOf(agentWrite)).toMatchObject({ code: 'forbidden', reason: 'call.lane_forbids_tool' });
  });

  it('refuses a call whose inbound token names another lane than the signed run context', async () => {
    const h = harness();
    const token = await runContext(h.clock, { lane: 'step' });
    const claims = Buffer.from(
      JSON.stringify({ sub: 'client', scope: 'bosun-gateway/lane.approved' }),
    ).toString('base64url');
    const call = await viaGateway(
      h,
      requestEvent(
        'tms___getShipment',
        { reference: 'HF-SEA-10023' },
        { runContext: token, authorization: `Bearer e30.${claims}.sig` },
      ),
      new FakeTms().target,
    );
    expect(errorOf(call)).toMatchObject({ code: 'forbidden', reason: 'lane.mismatch' });
  });
});

describe('request interceptor: idempotency keys', () => {
  it('overwrites a model-supplied idempotency key with the platform-derived key', async () => {
    const h = harness();
    const token = await runContext(h.clock, { lane: 'agent' });
    const event = requestEvent(
      'tms___createException',
      {
        reference: 'HF-SEA-10023',
        kind: 'WEIGHT_DISCREPANCY',
        summary: 'Declared 18 t, weighed 21 t',
        evidence: [],
        clientRef: 'chosen-by-the-model',
      },
      { runContext: token },
    );
    const output = await interceptRequest(h.deps, event, new AbortController().signal);
    const sent = forwardedArguments(output);
    expect(sent.clientRef).not.toBe('chosen-by-the-model');
    expect(String(sent.clientRef)).toMatch(/^agent:[0-9a-f]{64}$/);
    expect(DERIVED_KEY_PATTERN.test(String(sent.clientRef))).toBe(true);
    // The same call with another value in the key argument is the same call: the model cannot make a new key.
    const again = await interceptRequest(
      h.deps,
      requestEvent(
        'tms___createException',
        {
          reference: 'HF-SEA-10023',
          kind: 'WEIGHT_DISCREPANCY',
          summary: 'Declared 18 t, weighed 21 t',
          evidence: [],
          clientRef: 'another-choice',
        },
        { runContext: token, id: 2 },
      ),
      new AbortController().signal,
    );
    expect(again.mcp.transformedGatewayResponse?.body).toMatchObject({ result: { isError: true } });
    expect(
      errorOf({
        body: JsonObjectSchema.parse(again.mcp.transformedGatewayResponse?.body),
        statusCode: 200,
        dispatched: false,
      }).reason,
    ).toBe('ledger.in_flight');
  });

  it('writes the executor key from the header over the key argument on the step lane', async () => {
    const h = harness();
    const token = await runContext(h.clock);
    const output = await interceptRequest(
      h.deps,
      requestEvent(
        'tms___postCharge',
        { ...CHARGE, idempotencyKey: 'from-the-arguments' },
        { runContext: token, idempotencyKey: STEP_KEY },
      ),
      new AbortController().signal,
    );
    expect(forwardedArguments(output).idempotencyKey).toBe(STEP_KEY);
    expect([...h.ledger.entries.keys()].some((id) => id.endsWith(STEP_KEY))).toBe(true);
    expect(ledgerEntrySortKey(STEP_KEY)).toBe(`IDEM#${STEP_KEY}`);
  });

  it('refuses a step-lane write without a key, or with a key of another step', async () => {
    const h = harness();
    const token = await runContext(h.clock);
    const none = await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, { runContext: token }),
      new FakeTms().target,
    );
    expect(errorOf(none)).toMatchObject({ code: 'validation', reason: 'idempotency_key.invalid' });
    const foreign = await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, {
        runContext: token,
        idempotencyKey: `step:${OTHER_STEP}:${'d'.repeat(64)}`,
      }),
      new FakeTms().target,
    );
    expect(errorOf(foreign).reason).toBe('idempotency_key.invalid');
    expect(h.ledger.entries.size).toBe(0);
  });

  it('refuses arguments the catalogue schema rejects before anything is reserved', async () => {
    const h = harness();
    const token = await runContext(h.clock);
    const call = await viaGateway(
      h,
      requestEvent(
        'tms___postCharge',
        { ...CHARGE, amountMinor: -5 },
        { runContext: token, idempotencyKey: STEP_KEY },
      ),
      new FakeTms().target,
    );
    expect(errorOf(call)).toMatchObject({ code: 'validation', reason: 'input.invalid' });
    expect(h.ledger.entries.size).toBe(0);
  });
});

describe('request interceptor: approval tokens', () => {
  const charge = descriptor('tms___postCharge');
  const hashOf = (input: JsonObject) =>
    actionHash(
      buildAction({
        tenantId: TENANT,
        environment: 'test',
        tool: charge,
        input,
        idempotencyKey: STEP_KEY,
        connectionId: TMS_CONNECTION,
      }),
    );

  async function approvedCall(
    h: ReturnType<typeof harness>,
    approval: string,
    input: JsonObject = CHARGE,
    id = 1,
  ) {
    const token = await runContext(h.clock, { lane: 'approved' });
    const tms = new FakeTms();
    const call = await viaGateway(
      h,
      requestEvent('tms___postCharge', input, {
        runContext: token,
        idempotencyKey: STEP_KEY,
        approvalToken: approval,
        id,
      }),
      tms.target,
    );
    return { call, tms };
  }

  it('lets the approved call through once, with the exact action the approval was given for', async () => {
    const h = harness();
    const approval = await approvalToken(h.clock, { ah: hashOf(CHARGE) });
    const { call, tms } = await approvedCall(h, approval);
    expect(call.dispatched).toBe(true);
    expect(tms.effects).toEqual(['charge:chg_1']);
    expect(ledgerMetaOf(call)).toMatchObject({ ledgerState: 'COMMITTED', replayed: false });
  });

  it('refuses an approval token for a different amount', async () => {
    const h = harness();
    const approval = await approvalToken(h.clock, { ah: hashOf({ ...CHARGE, amountMinor: 9_000 }) });
    const { call, tms } = await approvedCall(h, approval);
    expect(errorOf(call)).toMatchObject({ code: 'approval_invalid', reason: 'approval.action_mismatch' });
    expect(tms.calls).toHaveLength(0);
  });

  it('refuses an approval token for a different tool', async () => {
    const h = harness();
    const voidTool = descriptor('tms___voidCharge');
    const other = actionHash(
      buildAction({
        tenantId: TENANT,
        environment: 'test',
        tool: voidTool,
        input: { chargeId: 'chg_1', reason: 'x' },
        idempotencyKey: STEP_KEY,
        connectionId: TMS_CONNECTION,
      }),
    );
    const { call } = await approvedCall(h, await approvalToken(h.clock, { ah: other }));
    expect(errorOf(call).reason).toBe('approval.action_mismatch');
  });

  it('refuses an approval token for a different run or tenant', async () => {
    const h = harness();
    const otherRun = await approvedCall(
      h,
      await approvalToken(h.clock, { ah: hashOf(CHARGE), run: OTHER_RUN_ID }),
    );
    expect(errorOf(otherRun.call).reason).toBe('approval.wrong_run');
    const otherTenant = await approvedCall(
      h,
      await approvalToken(h.clock, { ah: hashOf(CHARGE), tid: OTHER_TENANT }),
    );
    expect(errorOf(otherTenant.call).reason).toBe('approval.wrong_tenant');
    const forged = await approvedCall(
      h,
      await approvalToken(h.clock, { ah: hashOf(CHARGE) }, keyPair('alias-attacker').signer),
    );
    expect(errorOf(forged.call).reason).toBe('approval.bad_signature');
  });

  it('refuses a used approval token: its nonce is spent on the first call', async () => {
    const h = harness();
    const approval = await approvalToken(h.clock, { ah: hashOf(CHARGE) });
    const first = await approvedCall(h, approval);
    expect(first.call.dispatched).toBe(true);
    expect([...h.ledger.nonces.values()]).toEqual([STEP_KEY]);

    // Presented for any other call, the token's binding fails first.
    const otherKey = `step:post-fees:${'e'.repeat(64)}`;
    const token = await runContext(h.clock, { lane: 'approved' });
    const reuse = await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, {
        runContext: token,
        idempotencyKey: otherKey,
        approvalToken: approval,
        id: 7,
      }),
      new FakeTms().target,
    );
    expect(errorOf(reuse)).toMatchObject({ code: 'approval_invalid', reason: 'approval.action_mismatch' });

    // A second token for the same action whose nonce was already spent elsewhere is refused as used.
    const second = harness();
    const spent = await approvalToken(second.clock, {
      ah: hashOf(CHARGE),
      nonce: 'c3BlbnQtb24tYW5vdGhlci1jYWxs',
    });
    for (const [id] of second.ledger.nonces) second.ledger.nonces.delete(id);
    second.ledger.nonces.set(
      `${TENANT}#test#c3BlbnQtb24tYW5vdGhlci1jYWxs`,
      `step:post-fees:${'f'.repeat(64)}`,
    );
    const { call, tms } = await approvedCall(second, spent);
    expect(errorOf(call)).toMatchObject({ code: 'approval_invalid', reason: 'approval.already_used' });
    expect(tms.calls).toHaveLength(0);
  });

  it('refuses the approved lane without a token and a token on the step lane', async () => {
    const h = harness();
    const approved = await runContext(h.clock, { lane: 'approved' });
    const without = await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, { runContext: approved, idempotencyKey: STEP_KEY }),
      new FakeTms().target,
    );
    expect(errorOf(without)).toMatchObject({ code: 'approval_required', reason: 'approval.missing' });
    const step = await runContext(h.clock, { lane: 'step' });
    const stray = await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, {
        runContext: step,
        idempotencyKey: STEP_KEY,
        approvalToken: 'x.y.z',
      }),
      new FakeTms().target,
    );
    expect(errorOf(stray).reason).toBe('approval.unexpected');
  });

  it('refuses a read on the approved lane, where no token can be bound to an action', async () => {
    const h = harness();
    const approved = await runContext(h.clock, { lane: 'approved' });
    const tms = new FakeTms();
    const read = await viaGateway(
      h,
      requestEvent(
        'tms___getShipment',
        { reference: 'HF-SEA-10023' },
        { runContext: approved, approvalToken: 'x.y.z' },
      ),
      tms.target,
    );
    // Core's `authorizeCall` keeps the approved lane to writes, the only calls a token binds to.
    expect(errorOf(read)).toMatchObject({ code: 'forbidden', reason: 'call.lane_forbids_tool' });
    expect(tms.calls).toHaveLength(0);
  });
});

describe('request interceptor: fails closed', () => {
  it('denies a write when DynamoDB answers with an error, and sends nothing', async () => {
    const h = harness();
    h.ledger.fault = 'error';
    const token = await runContext(h.clock);
    const tms = new FakeTms();
    const call = await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, { runContext: token, idempotencyKey: STEP_KEY }),
      tms.target,
    );
    expect(call.dispatched).toBe(false);
    expect(tms.calls).toHaveLength(0);
    expect(errorOf(call).code).toBe('upstream_timeout');
    expect(JSON.stringify(call.body)).not.toContain('ProvisionedThroughput');
  });

  it('denies a write when DynamoDB does not answer before the deadline', async () => {
    const h = harness({ deadlineMs: 50 });
    h.ledger.fault = 'hang';
    const token = await runContext(h.clock);
    const tms = new FakeTms();
    const call = await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, { runContext: token, idempotencyKey: STEP_KEY }),
      tms.target,
    );
    expect(call.dispatched).toBe(false);
    expect(tms.calls).toHaveLength(0);
    expect(errorOf(call)).toMatchObject({ code: 'upstream_timeout', reason: 'deadline' });
  });

  it('denies an approved call when the nonce store fails, without spending the token', async () => {
    const h = harness();
    const charge = descriptor('tms___postCharge');
    const hash = actionHash(
      buildAction({
        tenantId: TENANT,
        environment: 'test',
        tool: charge,
        input: CHARGE,
        idempotencyKey: STEP_KEY,
        connectionId: TMS_CONNECTION,
      }),
    );
    h.ledger.fault = 'error';
    const token = await runContext(h.clock, { lane: 'approved' });
    const call = await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, {
        runContext: token,
        idempotencyKey: STEP_KEY,
        approvalToken: await approvalToken(h.clock, { ah: hash }),
      }),
      new FakeTms().target,
    );
    expect(errorOf(call)).toMatchObject({ code: 'upstream_timeout', reason: 'approval.nonce_store_error' });
    expect(h.ledger.nonces.size).toBe(0);
  });

  it('denies every call when the interceptor has no configuration', async () => {
    const output = await runIntercepted(
      requestEvent('tms___getShipment', { reference: 'HF-SEA-10023' }),
      undefined,
      () => {
        throw new Error('BOSUN_TENANT_ID: Required');
      },
      interceptRequest,
      requestFailure,
    );
    expect(output.mcp.transformedGatewayRequest).toBeUndefined();
    expect(output.mcp.transformedGatewayResponse?.body).toMatchObject({ id: 1, result: { isError: true } });
  });

  it('never writes a header value or an argument into a log line', async () => {
    const h = harness();
    const token = await runContext(h.clock);
    await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, { runContext: token, idempotencyKey: STEP_KEY }),
      new FakeTms().target,
    );
    const logs = h.logLines.join('\n');
    expect(logs).not.toContain(token.slice(0, 20));
    expect(logs).not.toContain('HF-SEA-10023');
    expect(logs).not.toContain(createHash('sha256').update(token).digest('hex').slice(0, 12));
  });
});

describe('request interceptor: decision records', () => {
  it('records an interceptor refusal against the run, and the policy decision of a dispatched call', async () => {
    const h = harness();
    const token = await runContext(h.clock, { tools: ['tms___getShipment'] });
    await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, { runContext: token, idempotencyKey: STEP_KEY }),
      new FakeTms().target,
    );
    await viaGateway(
      h,
      requestEvent('tms___getShipment', { reference: 'HF-SEA-10023' }, { runContext: token, id: 2 }),
      new FakeTms().target,
    );
    expect(h.objects.decisions.map((record) => [record.source, record.effect, record.tool])).toEqual([
      ['interceptor', 'deny', tool('tms___postCharge')],
      ['policy_engine', 'allow', tool('tms___getShipment')],
    ]);
    expect(h.objects.decisions[0]).toMatchObject({
      tenantId: TENANT,
      environment: 'test',
      reason: 'call.tool_not_in_step',
    });
    expect(
      resultOf(
        await viaGateway(
          h,
          requestEvent('tms___getShipment', { reference: 'HF-SEA-10023' }, { runContext: token, id: 2 }),
          new FakeTms().target,
        ),
      ).isError,
    ).toBe(false);
    // A repeated delivery writes the same record, not a second one.
    expect(h.objects.decisions).toHaveLength(2);
  });
});
