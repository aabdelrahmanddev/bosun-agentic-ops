import { type S3Client, S3ServiceException } from '@aws-sdk/client-s3';
import {
  type JsonObject,
  JsonObjectSchema,
  policySessionId,
  type RecordedCallObject,
  RecordedCallObjectSchema,
} from '@bosun/contracts';
import { actionHash, buildAction, GATEWAY_DENIAL_TEXT } from '@bosun/core';
import { describe, expect, it } from 'vitest';
import { s3Objects } from '../src/adapters/s3-objects.ts';
import { runIntercepted } from '../src/invoke.ts';
import { RECORDING_FAILED_METRIC } from '../src/recordings.ts';
import { interceptRequest, requestFailure } from '../src/request.ts';
import { interceptResponse, responseFailure } from '../src/response.ts';
import {
  approvalToken,
  CHARGE,
  descriptor,
  harness,
  OTHER_TENANT,
  RUN_ID,
  requestEvent,
  responseEvent,
  runContext,
  STEP,
  STEP_KEY,
  TENANT,
  TMS_CONNECTION,
} from './support/fixtures.ts';
import { resultOf, type Target, viaGateway } from './support/gateway.ts';
import { FakeTms } from './support/tms.ts';

/**
 * Recorded calls for replay (TD-24): one create-only record per call the request interceptor lets through, one per
 * answer, never a header value, and never at the cost of the call. Recording is evidence, not a control.
 */

const PREFIX = `${TENANT}/test/payloads/${RUN_ID}/calls/`;
const SHIPMENT = { reference: 'HF-SEA-10023' } as const satisfies JsonObject;

/** The gateway refusing a call for policy: the fixed text in place of the target's answer. */
const policyDenies: Target = () => ({
  status: 200,
  result: { content: [{ type: 'text', text: GATEWAY_DENIAL_TEXT }], isError: true },
});

function forwarded(output: Awaited<ReturnType<typeof interceptRequest>>): JsonObject | undefined {
  const body = output.mcp.transformedGatewayRequest?.body;
  return body === undefined ? undefined : JsonObjectSchema.parse(body.params);
}

describe('call records', () => {
  it('records a read it lets through, and its answer, with no header value in either', async () => {
    const h = harness();
    const token = await runContext(h.clock, { lane: 'agent', tools: ['tms___getShipment'] });
    const authorization = 'Bearer aaa.eyJzY29wZSI6ImxhbmUuYWdlbnQifQ.sig';
    const call = await viaGateway(
      h,
      requestEvent('tms___getShipment', SHIPMENT, { runContext: token, authorization }),
      new FakeTms().target,
    );
    expect(resultOf(call).isError).toBe(false);

    expect([...h.objects.calls.keys()]).toHaveLength(1);
    const [[key, record]] = [...h.objects.calls.entries()] as [[string, unknown]];
    expect(key.startsWith(PREFIX)).toBe(true);
    expect(record).toMatchObject({
      version: 1,
      tenantId: TENANT,
      environment: 'test',
      runId: RUN_ID,
      stepId: STEP,
      tool: 'tms___getShipment',
      lane: 'agent',
      input: SHIPMENT,
      policySessionId: policySessionId(RUN_ID, 0),
      at: h.clock.now().toISOString(),
      recordedBy: 'request_interceptor',
    });
    expect([...h.objects.answers.values()]).toEqual([
      expect.objectContaining({ verdict: 'allow', outcome: 'success', runId: RUN_ID }),
    ]);
    const stored = JSON.stringify([...h.objects.calls.values(), ...h.objects.answers.values()]);
    expect(stored).not.toContain(token);
    expect(stored).not.toContain('eyJzY29wZSI6ImxhbmUuYWdlbnQifQ');
  });

  it('records an approved write with the platform key and never the approval token', async () => {
    const h = harness();
    const approval = await approvalToken(h.clock, {
      ah: actionHash(
        buildAction({
          tenantId: TENANT,
          environment: 'test',
          tool: descriptor('tms___postCharge'),
          input: CHARGE,
          idempotencyKey: STEP_KEY,
          connectionId: TMS_CONNECTION,
        }),
      ),
    });
    const token = await runContext(h.clock, { lane: 'approved' });
    const tms = new FakeTms();
    await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, {
        runContext: token,
        idempotencyKey: STEP_KEY,
        approvalToken: approval,
      }),
      tms.target,
    );
    expect(tms.effects).toHaveLength(1);
    const [record] = [...h.objects.calls.values()];
    expect(record).toMatchObject({ tool: 'tms___postCharge', lane: 'approved' });
    expect(record?.input).toMatchObject({ ...CHARGE, idempotencyKey: STEP_KEY });
    const stored = JSON.stringify([...h.objects.calls.values(), ...h.objects.answers.values()]);
    expect(stored).not.toContain(approval);
    expect(stored).not.toContain(token);
  });

  it('records a call the policy engine denied, as denied and not sent', async () => {
    const h = harness();
    const token = await runContext(h.clock, { tools: ['tms___getShipment'] });
    await viaGateway(h, requestEvent('tms___getShipment', SHIPMENT, { runContext: token }), policyDenies);
    expect([...h.objects.calls.values()].map((record) => record.recordedBy)).toEqual(['request_interceptor']);
    expect([...h.objects.answers.values()]).toEqual([
      expect.objectContaining({ verdict: 'deny', outcome: 'not_sent' }),
    ]);
  });

  it('records a call the request interceptor never saw, from the response side', async () => {
    // If the policy engine refuses before the request interceptor runs, only the response interceptor sees it.
    const h = harness();
    const token = await runContext(h.clock, { tools: ['tms___getShipment'] });
    const request = requestEvent('tms___getShipment', SHIPMENT, { runContext: token });
    await runIntercepted(
      responseEvent(request, 200, {
        jsonrpc: '2.0',
        id: 1,
        result: { content: [{ type: 'text', text: GATEWAY_DENIAL_TEXT }], isError: true },
      }),
      undefined,
      () => h.deps,
      interceptResponse,
      responseFailure,
    );
    expect([...h.objects.calls.values()]).toEqual([
      expect.objectContaining({ recordedBy: 'response_interceptor', input: SHIPMENT }),
    ]);
  });

  it('records only the answer of a call whose policy session was invalidated', async () => {
    const h = harness();
    const token = await runContext(h.clock, { tools: ['tms___getShipment'] });
    const request = requestEvent('tms___getShipment', SHIPMENT, { runContext: token });
    await runIntercepted(
      responseEvent(request, 409, {
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32600, message: 'Session invalid' },
      }),
      undefined,
      () => h.deps,
      interceptResponse,
      responseFailure,
    );
    expect(h.objects.calls.size).toBe(0);
    expect([...h.objects.answers.values()]).toEqual([
      expect.objectContaining({ verdict: 'session_invalidated', outcome: 'not_sent' }),
    ]);
  });

  it('records nothing for a call it refuses, and one record for a request the gateway delivers twice', async () => {
    const h = harness();
    const token = await runContext(h.clock, { tools: ['tms___getShipment'] });
    await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, { runContext: token, idempotencyKey: STEP_KEY }),
      new FakeTms().target,
    );
    expect(h.objects.calls.size).toBe(0);
    const event = requestEvent('tms___getShipment', SHIPMENT, { runContext: token, id: 7 });
    await runIntercepted(event, undefined, () => h.deps, interceptRequest, requestFailure);
    h.clock.advanceSeconds(2);
    await runIntercepted(event, undefined, () => h.deps, interceptRequest, requestFailure);
    expect(h.objects.calls.size).toBe(1);
    expect([...h.objects.calls.values()][0]?.at).toBe(new Date(h.clock.now().getTime() - 2000).toISOString());
  });
});

describe('a recording that fails', () => {
  async function readThrough(fault: 'error' | 'hang', deadlineMs?: number) {
    const h = harness(deadlineMs === undefined ? {} : { deadlineMs });
    h.objects.recordingFault = fault;
    const token = await runContext(h.clock, { tools: ['tms___getShipment', 'tms___postCharge'] });
    const read = await runIntercepted(
      requestEvent('tms___getShipment', SHIPMENT, { runContext: token }),
      undefined,
      () => h.deps,
      interceptRequest,
      requestFailure,
    );
    const tms = new FakeTms();
    const write = await viaGateway(
      h,
      requestEvent('tms___postCharge', CHARGE, { runContext: token, idempotencyKey: STEP_KEY, id: 2 }),
      tms.target,
    );
    return { h, read, write, tms };
  }

  it.each(['error', 'hang'] as const)('(%s) changes no decision and holds no call', async (fault) => {
    const { h, read, write, tms } = await readThrough(fault);
    // The read goes on with its arguments; the write is sent once and committed, as without recording.
    expect(forwarded(read)).toEqual({ name: 'tms___getShipment', arguments: SHIPMENT });
    expect(write.dispatched).toBe(true);
    expect(tms.effects).toHaveLength(1);
    expect(resultOf(write).isError).toBe(false);
    // The decision records, which are not recordings, are written as before.
    expect(h.objects.decisions.map((record) => record.effect)).toEqual(['allow']);
    expect(h.objects.calls.size).toBe(0);
    const failures = h.logLines
      .map((line) => JsonObjectSchema.parse(JSON.parse(line)))
      .filter((line) => line.metric === RECORDING_FAILED_METRIC);
    // The read's call; the write's call, then the write's call and answer from the response side.
    expect(failures).toHaveLength(4);
    expect(new Set(failures.map((line) => line.reason))).toEqual(
      new Set([fault === 'error' ? 'error' : 'timeout']),
    );
  });

  it('never runs the invocation into its fail-closed deadline', async () => {
    // With 300 ms for the whole invocation a store that hangs gets what is left after the margin, then the call
    // goes on; without the bound the deadline would fire and the read would be refused.
    for (const deadlineMs of [300, 200]) {
      const { h, read, write, tms } = await readThrough('hang', deadlineMs);
      expect(forwarded(read)).toEqual({ name: 'tms___getShipment', arguments: SHIPMENT });
      expect(write.dispatched).toBe(true);
      expect(tms.effects).toHaveLength(1);
      expect(resultOf(write).isError).toBe(false);
      const reasons = h.logLines
        .map((line) => JsonObjectSchema.parse(JSON.parse(line)))
        .filter((line) => line.metric === RECORDING_FAILED_METRIC)
        .map((line) => line.reason);
      expect(reasons).toHaveLength(4);
      // At 300 ms the budget is what the margin leaves (or nothing on a slow machine); at 200 ms it is nothing.
      const expected = deadlineMs === 300 ? ['timeout', 'no_time'] : ['no_time'];
      expect(reasons.every((reason) => expected.includes(String(reason)))).toBe(true);
      expect(h.logLines.join('\n')).not.toContain('interceptor failed closed');
    }
  });
});

describe('the S3 adapter for call records', () => {
  const record: RecordedCallObject = RecordedCallObjectSchema.parse({
    version: 1,
    tenantId: TENANT,
    environment: 'test',
    runId: RUN_ID,
    stepId: STEP,
    requestTag: 'a'.repeat(64),
    policySessionId: policySessionId(RUN_ID, 0),
    tool: 'tms___getShipment',
    lane: 'agent',
    input: SHIPMENT,
    at: '2026-12-13T10:15:00.000Z',
    recordedBy: 'request_interceptor',
  });

  function adapter(answer: () => Promise<unknown> = async () => ({})) {
    const sent: Record<string, unknown>[] = [];
    const client = {
      send: async (command: { input: Record<string, unknown> }) => {
        sent.push(command.input);
        return answer();
      },
    } as unknown as S3Client;
    const objects = s3Objects({
      client,
      bucket: 'bosun-dev-data',
      tenantId: TENANT,
      environment: 'test',
      signal: new AbortController().signal,
    });
    return { objects, sent };
  }

  it('writes create-only under the run prefix, keyed by the request tag, with a checksum', async () => {
    const { objects, sent } = adapter();
    await objects.putCall(record);
    expect(sent).toEqual([
      expect.objectContaining({
        Bucket: 'bosun-dev-data',
        Key: `${PREFIX}${'a'.repeat(64)}.json`,
        IfNoneMatch: '*',
        ChecksumAlgorithm: 'SHA256',
      }),
    ]);
  });

  it('takes an existing object as written, and refuses a record of another tenant', async () => {
    const exists = adapter(async () => {
      throw new S3ServiceException({
        name: 'PreconditionFailed',
        $fault: 'client',
        $metadata: { httpStatusCode: 412 },
        message: 'At least one of the pre-conditions you specified did not hold',
      });
    });
    await expect(exists.objects.putCall(record)).resolves.toBeUndefined();
    const { objects, sent } = adapter();
    await expect(objects.putCall({ ...record, tenantId: OTHER_TENANT })).rejects.toThrow(/another tenant/);
    expect(sent).toHaveLength(0);
  });
});
