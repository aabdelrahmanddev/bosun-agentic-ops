import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHandler } from '../src/handler.ts';
import { createLogger } from '../src/logger.ts';
import { ChangeLogSchema, ChangeSchema, FaultListSchema, ShipmentSchema } from '../src/schemas.ts';
import type { Harness } from './helpers.ts';
import { count, createHarness, DEMO_SHIPMENT, hanse, hanseAdmin } from './helpers.ts';

let tms: Harness;
beforeAll(async () => {
  tms = await createHarness();
});
beforeEach(() => tms.fresh());
afterAll(() => tms.close());

async function demoContainer(index = 0) {
  const response = await tms.call('GET', `/shipments/${DEMO_SHIPMENT}`, { claims: hanse });
  const container = ShipmentSchema.parse(response.body).containers[index];
  if (container === undefined) throw new Error(`the demo shipment has no container ${index}`);
  return container;
}

const arm = (body: Record<string, unknown>) => tms.call('PUT', '/admin/faults', { claims: hanseAdmin, body });
const armCorrectWeight = (extra: Record<string, unknown> = {}) =>
  arm({ operation: 'correctWeight', mode: 'commit_then_drop_response', remaining: 1, ...extra });

async function faults() {
  const response = await tms.call('GET', '/admin/faults', { claims: hanseAdmin });
  return FaultListSchema.parse(response.body).faults;
}

async function logOperations() {
  const response = await tms.call('GET', '/admin/change-log', {
    claims: hanseAdmin,
    query: { sinceLastReset: 'true' },
  });
  return ChangeLogSchema.parse(response.body).entries.map((entry) => entry.operation);
}

describe('the fault switch: commit, then drop the response', () => {
  it('commits the change, answers 504 with nothing useful, and lets findChange reconcile it', async () => {
    const container = await demoContainer();
    const path = `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`;
    const body = { declaredKg: container.declaredKg, correctedKg: 6930, clientRef: 'run-9:correct:1' };

    expect((await armCorrectWeight()).status).toBe(200);
    const dropped = await tms.call('POST', path, { claims: hanse, body });

    // The caller learns nothing: no change id, no code, no weight.
    expect(dropped.status).toBe(504);
    expect(dropped.body).toEqual({ message: 'Endpoint request timed out' });

    // The change is in the database and in the change log all the same.
    expect((await demoContainer()).correctedKg).toBe(6930);
    expect(
      await count(tms, 'change_log', `operation = 'correctWeight' AND reference = '${DEMO_SHIPMENT}'`),
    ).toBe(1);

    // The reconcile read finds it under the caller's reference.
    const found = await tms.call('GET', `/changes/${body.clientRef}`, { claims: hanse });
    expect(found.status).toBe(200);
    expect(ChangeSchema.parse(found.body)).toMatchObject({
      operation: 'correctWeight',
      reference: DEMO_SHIPMENT,
      before: { correctedKg: null },
      after: { containerNo: container.containerNo, correctedKg: 6930 },
    });

    // A blind retry is refused, so the lost response cannot turn into a second change.
    const retry = await tms.call('POST', path, { claims: hanse, body });
    expect(retry.status).toBe(409);
    expect(await count(tms, 'change_log', "operation = 'correctWeight'")).toBe(1);
  });

  it('disarms after one use: the next call gets its response', async () => {
    const [first, second] = [await demoContainer(0), await demoContainer(1)];
    await armCorrectWeight();

    const dropped = await tms.call(
      'POST',
      `/shipments/${DEMO_SHIPMENT}/containers/${first.containerNo}/weight`,
      {
        claims: hanse,
        body: { declaredKg: first.declaredKg, correctedKg: 6930, clientRef: 'run-9:correct:a' },
      },
    );
    const answered = await tms.call(
      'POST',
      `/shipments/${DEMO_SHIPMENT}/containers/${second.containerNo}/weight`,
      {
        claims: hanse,
        body: { declaredKg: second.declaredKg, correctedKg: 6050, clientRef: 'run-9:correct:b' },
      },
    );

    expect(dropped.status).toBe(504);
    expect(answered.status).toBe(200);
    expect(await faults()).toMatchObject([{ operation: 'correctWeight', remaining: 0, armed: false }]);
  });

  it('records arming, firing and disarming in the change log, with who armed it', async () => {
    const container = await demoContainer();
    await armCorrectWeight();
    await tms.call('POST', `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`, {
      claims: hanse,
      body: { declaredKg: container.declaredKg, correctedKg: 6930, clientRef: 'run-9:correct:2' },
    });

    expect(await logOperations()).toEqual([
      'admin.reset',
      'fault.armed',
      'correctWeight',
      'fault.fired',
      'fault.disarmed',
    ]);
    const response = await tms.call('GET', '/admin/change-log', {
      claims: hanseAdmin,
      query: { reference: DEMO_SHIPMENT },
    });
    const entries = ChangeLogSchema.parse(response.body).entries;
    expect(entries.map((entry) => [entry.operation, entry.actor])).toEqual([
      ['correctWeight', 'hanse-gateway'],
      ['fault.fired', 'hanse-gateway'],
      ['fault.disarmed', 'hanse-gateway'],
    ]);
    expect(await count(tms, 'change_log', "operation = 'fault.armed' AND actor = 'hanse-presenter'")).toBe(1);
  });

  it('waits delayMs before answering, after the commit', async () => {
    const container = await demoContainer();
    await armCorrectWeight({ delayMs: 12000 });
    const dropped = await tms.call(
      'POST',
      `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`,
      {
        claims: hanse,
        body: { declaredKg: container.declaredKg, correctedKg: 6930, clientRef: 'run-9:correct:3' },
      },
    );
    expect(dropped.status).toBe(504);
    expect(tms.sleeps).toEqual([12000]);
  });

  it('stays armed when the matching call fails, because a failed call commits nothing', async () => {
    const container = await demoContainer();
    await armCorrectWeight();
    const refused = await tms.call(
      'POST',
      `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`,
      {
        claims: hanse,
        body: { declaredKg: container.declaredKg + 1, correctedKg: 6930, clientRef: 'run-9:correct:4' },
      },
    );
    expect(refused.status).toBe(409);
    expect(await faults()).toMatchObject([{ remaining: 1, armed: true }]);
  });

  it('touches only the armed operation', async () => {
    const container = await demoContainer();
    await armCorrectWeight();
    const charge = await tms.call('POST', '/charges', {
      claims: hanse,
      body: {
        reference: DEMO_SHIPMENT,
        containerNo: container.containerNo,
        chargeType: 'REWEIGH_FEE',
        amountMinor: 18000,
        currency: 'EUR',
        idempotencyKey: 'run-9:fee:1',
      },
    });
    expect(charge.status).toBe(201);
    expect(await faults()).toMatchObject([{ remaining: 1, armed: true }]);
  });

  it('does not fire on an idempotent replay, which commits nothing', async () => {
    const container = await demoContainer();
    const body = {
      reference: DEMO_SHIPMENT,
      containerNo: container.containerNo,
      chargeType: 'REWEIGH_FEE',
      amountMinor: 18000,
      currency: 'EUR',
      idempotencyKey: 'run-9:fee:2',
    };
    await tms.call('POST', '/charges', { claims: hanse, body });
    await arm({ operation: 'postCharge', mode: 'commit_then_drop_response', remaining: 1 });

    const replay = await tms.call('POST', '/charges', { claims: hanse, body });
    expect(replay.status).toBe(200);
    expect(await faults()).toMatchObject([{ operation: 'postCharge', remaining: 1 }]);
  });

  it('can be disarmed by hand, which is recorded too', async () => {
    await armCorrectWeight();
    await arm({ operation: 'correctWeight', mode: 'commit_then_drop_response', remaining: 0 });
    expect(await faults()).toMatchObject([{ remaining: 0, armed: false }]);
    expect(await logOperations()).toEqual(['admin.reset', 'fault.armed', 'fault.disarmed']);
  });

  it('lives in the database, not in the process: a second handler instance sees it', async () => {
    const container = await demoContainer();
    await armCorrectWeight();
    const other = secondInstance(tms);
    const dropped = await other(
      'POST',
      `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`,
      {
        declaredKg: container.declaredKg,
        correctedKg: 6930,
        clientRef: 'run-9:correct:5',
      },
    );
    expect(dropped).toBe(504);
  });
});

/** A second handler over the same database, standing in for another Lambda instance. */
function secondInstance(harness: Harness) {
  let id = 0;
  const handler = createHandler({
    db: harness.db,
    newId: (prefix) => {
      id += 1;
      return `${prefix}_other${id}`;
    },
    seedFor: () => undefined,
    sleep: () => Promise.resolve(),
    log: createLogger(() => undefined),
  });
  return async (method: string, path: string, body: unknown): Promise<number | undefined> => {
    const result = await handler({
      rawPath: path,
      body: JSON.stringify(body),
      requestContext: { requestId: 'other-1', http: { method }, authorizer: { jwt: { claims: hanse } } },
    });
    return result.statusCode;
  };
}
