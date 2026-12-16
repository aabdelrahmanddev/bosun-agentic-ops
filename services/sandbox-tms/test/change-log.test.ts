import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RESET_VOID_REASON, resetDataset } from '../src/operations/admin-reset.ts';
import { ChangeLogSchema, ChargeResultSchema, ResetResultSchema, ShipmentSchema } from '../src/schemas.ts';
import { bundledSeed } from '../src/seed.ts';
import type { Harness } from './helpers.ts';
import { count, createHarness, DEMO_SHIPMENT, hanse, hanseAdmin } from './helpers.ts';

let tms: Harness;
beforeAll(async () => {
  tms = await createHarness();
});
beforeEach(() => tms.fresh());
afterAll(() => tms.close());

async function demoShipment() {
  const response = await tms.call('GET', `/shipments/${DEMO_SHIPMENT}`, { claims: hanse });
  return ShipmentSchema.parse(response.body);
}

async function changeLog(query: Record<string, string> = {}) {
  const response = await tms.call('GET', '/admin/change-log', { claims: hanseAdmin, query });
  expect(response.status).toBe(200);
  return ChangeLogSchema.parse(response.body).entries;
}

/** One of each write on the demo shipment. Returns the references used. */
async function makeChanges() {
  const container = (await demoShipment()).containers[0];
  if (container === undefined) throw new Error('the demo shipment has no container');
  const results = [
    await tms.call('POST', '/exceptions', {
      claims: hanse,
      body: {
        reference: DEMO_SHIPMENT,
        kind: 'WEIGHT_DISCREPANCY',
        summary: 'Measured above declared',
        evidence: ['6930 kg against 6400 kg'],
        clientRef: 'run-3:exception',
      },
    }),
    await tms.call('POST', `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`, {
      claims: hanse,
      body: { declaredKg: container.declaredKg, correctedKg: 6930, clientRef: 'run-3:correct' },
    }),
    await tms.call('POST', '/charges', {
      claims: hanse,
      body: {
        reference: DEMO_SHIPMENT,
        containerNo: container.containerNo,
        chargeType: 'REWEIGH_FEE',
        amountMinor: 18000,
        currency: 'EUR',
        idempotencyKey: 'run-3:fee',
      },
    }),
  ];
  expect(results.map((result) => result.status)).toEqual([201, 200, 201]);
  return container;
}

describe('the change log is append-only', () => {
  beforeEach(async () => {
    await makeChanges();
  });

  it.each([
    ['UPDATE', "UPDATE change_log SET actor = 'someone-else'"],
    ['UPDATE of no row', "UPDATE change_log SET actor = 'x' WHERE id = 'no-such-id'"],
    ['DELETE', 'DELETE FROM change_log'],
    ['DELETE of one row', "DELETE FROM change_log WHERE operation = 'postCharge'"],
    ['TRUNCATE', 'TRUNCATE change_log'],
  ])('the database rejects %s', async (_name, sql) => {
    const before = await count(tms, 'change_log');
    await expect(tms.pg.query(sql)).rejects.toThrow(/append-only/);
    expect(await count(tms, 'change_log')).toBe(before);
    expect(await count(tms, 'change_log', "actor = 'someone-else'")).toBe(0);
  });

  it('rejects them through the service database port as well', async () => {
    await expect(
      tms.db.query('DELETE FROM change_log WHERE dataset = :dataset', { dataset: 'hanse' }),
    ).rejects.toThrow(/append-only/);
  });
});

describe('every write appends one entry in the transaction of the change', () => {
  it('records operation, reference, the caller reference, the actor and the state before and after', async () => {
    const container = await makeChanges();
    const entries = await changeLog({ reference: DEMO_SHIPMENT });

    expect(entries).toMatchObject([
      {
        operation: 'createException',
        reference: DEMO_SHIPMENT,
        clientRef: 'run-3:exception',
        actor: 'hanse-gateway',
        before: null,
        after: { kind: 'WEIGHT_DISCREPANCY', status: 'OPEN' },
      },
      {
        operation: 'correctWeight',
        clientRef: 'run-3:correct',
        before: { containerNo: container.containerNo, declaredKg: container.declaredKg, correctedKg: null },
        after: { containerNo: container.containerNo, declaredKg: container.declaredKg, correctedKg: 6930 },
      },
      {
        operation: 'postCharge',
        clientRef: 'run-3:fee',
        before: null,
        after: { chargeType: 'REWEIGH_FEE', amountMinor: 18000, currency: 'EUR', status: 'POSTED' },
      },
    ]);
    for (const entry of entries) {
      expect(Number.isNaN(Date.parse(entry.time))).toBe(false);
      expect(entry.changeId).toMatch(/^log_/);
    }
  });

  it('records voids and cancellations, the latter without a caller reference', async () => {
    await tms.call('POST', '/charges/chg_seed_0006/void', {
      claims: hanse,
      body: { reason: 'waived', idempotencyKey: 'run-3:void' },
    });
    await tms.call('POST', '/shipments/HF-SEA-10019/cancel', {
      claims: hanse,
      body: { reason: 'withdrawn' },
    });

    expect(await changeLog({ reference: 'HF-SEA-10019' })).toMatchObject([
      {
        operation: 'voidCharge',
        clientRef: 'run-3:void',
        before: { chargeId: 'chg_seed_0006', status: 'POSTED' },
        after: { chargeId: 'chg_seed_0006', status: 'VOID', voidReason: 'waived' },
      },
      {
        operation: 'cancelShipment',
        clientRef: null,
        before: { status: 'IN_TRANSIT' },
        after: { status: 'CANCELLED', reason: 'withdrawn' },
      },
    ]);
  });

  it('records nothing for a write that was refused', async () => {
    await tms.call('POST', '/charges', {
      claims: hanse,
      body: {
        reference: DEMO_SHIPMENT,
        containerNo: 'ZZZU0000000',
        chargeType: 'REWEIGH_FEE',
        amountMinor: 18000,
        currency: 'EUR',
        idempotencyKey: 'run-3:refused',
      },
    });
    expect(await changeLog({ reference: DEMO_SHIPMENT })).toEqual([]);
  });

  it('returns the newest entries, oldest first, when there are more than the limit', async () => {
    await makeChanges();
    const all = await changeLog();
    expect(all.map((entry) => entry.operation)).toEqual([
      'admin.reset',
      'createException',
      'correctWeight',
      'postCharge',
    ]);
    const lastTwo = await changeLog({ limit: '2' });
    expect(lastTwo.map((entry) => entry.operation)).toEqual(['correctWeight', 'postCharge']);
  });
});

describe('reset', () => {
  it('restores the seed data, voids the charges callers posted, clears the fault switch and keeps the change log', async () => {
    const seeded = await demoShipment();
    expect(seeded.charges).toEqual([]);
    await makeChanges();
    await tms.call('POST', `/shipments/${DEMO_SHIPMENT}/cancel`, { claims: hanse, body: { reason: 'test' } });
    await tms.call('POST', '/charges/chg_seed_0006/void', {
      claims: hanse,
      body: { reason: 'test', idempotencyKey: 'run-3:void' },
    });
    await tms.call('PUT', '/admin/faults', {
      claims: hanseAdmin,
      body: { operation: 'correctWeight', mode: 'commit_then_drop_response', remaining: 3 },
    });
    const changed = await demoShipment();
    expect(changed).not.toEqual(seeded);
    const [fee] = changed.charges;
    if (fee === undefined) throw new Error('the fee was not posted');
    const logBefore = await count(tms, 'change_log', "dataset = 'hanse'");

    const response = await tms.call('POST', '/admin/reset', { claims: hanseAdmin });
    expect(response.status).toBe(200);
    expect(ResetResultSchema.parse(response.body)).toMatchObject({
      dataset: 'hanse',
      shipments: 12,
      containers: 25,
      charges: 6,
      voidedCharges: 1,
    });

    // The booking is the seed's again, except that the fee posted on it is still there, voided.
    expect(await demoShipment()).toEqual({
      ...seeded,
      charges: [{ ...fee, status: 'VOID', voidedAt: expect.any(String), voidReason: RESET_VOID_REASON }],
    });
    expect(await count(tms, 'exceptions', "dataset = 'hanse'")).toBe(0);
    expect(await count(tms, 'faults', "dataset = 'hanse'")).toBe(0);
    expect(
      await count(tms, 'charges', "dataset = 'hanse' AND charge_id = 'chg_seed_0006' AND status = 'POSTED'"),
    ).toBe(1);
    expect(await count(tms, 'shipments', "dataset = 'hanse' AND status = 'CANCELLED'")).toBe(0);

    // Nothing was removed from the log; the reset added the disarming of the fault, the void and itself.
    expect(await count(tms, 'change_log', "dataset = 'hanse'")).toBe(logBefore + 3);
    expect((await changeLog({ limit: '3' })).map((entry) => [entry.operation, entry.actor])).toEqual([
      ['fault.disarmed', 'hanse-presenter'],
      ['charge.voided', 'hanse-presenter'],
      ['admin.reset', 'hanse-presenter'],
    ]);
    const sinceReset = await changeLog({ sinceLastReset: 'true' });
    expect(sinceReset.map((entry) => [entry.operation, entry.actor])).toEqual([
      ['admin.reset', 'hanse-presenter'],
    ]);
  });

  it('keeps used references used, as a real system would', async () => {
    const container = await makeChanges();
    await tms.call('POST', '/admin/reset', { claims: hanseAdmin });

    const again = await tms.call(
      'POST',
      `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`,
      {
        claims: hanse,
        body: { declaredKg: container.declaredKg, correctedKg: 6930, clientRef: 'run-3:correct' },
      },
    );
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: 'CLIENT_REF_ALREADY_USED' });
  });

  it('shows one rehearsal at a time with sinceLastReset', async () => {
    await makeChanges();
    await tms.call('POST', '/admin/reset', { claims: hanseAdmin });
    const container = (await demoShipment()).containers[0];
    if (container === undefined) throw new Error('the demo shipment has no container');
    await tms.call('POST', `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`, {
      claims: hanse,
      body: { declaredKg: container.declaredKg, correctedKg: 6930, clientRef: 'run-4:correct' },
    });

    const thisRehearsal = await changeLog({ reference: DEMO_SHIPMENT, sinceLastReset: 'true' });
    expect(thisRehearsal.map((entry) => entry.clientRef)).toEqual(['run-4:correct']);
    const everything = await changeLog({ reference: DEMO_SHIPMENT });
    expect(everything.filter((entry) => entry.operation === 'correctWeight')).toHaveLength(2);
  });
});

describe('reset keeps every charge a caller posted, voided', () => {
  /** One re-weigh fee per container of the demo shipment, as a rehearsal's run posts them. */
  async function postFees(rehearsal: string) {
    const { containers } = await demoShipment();
    const posted = [];
    for (const container of containers) {
      const response = await tms.call('POST', '/charges', {
        claims: hanse,
        body: {
          reference: DEMO_SHIPMENT,
          containerNo: container.containerNo,
          chargeType: 'REWEIGH_FEE',
          amountMinor: 18000,
          currency: 'EUR',
          idempotencyKey: `${rehearsal}:fee:${container.containerNo}`,
        },
      });
      posted.push({ status: response.status, charge: ChargeResultSchema.parse(response.body) });
    }
    return posted;
  }

  async function reset() {
    const response = await tms.call('POST', '/admin/reset', { claims: hanseAdmin });
    expect(response.status).toBe(200);
    return ResetResultSchema.parse(response.body);
  }

  const demoCharges = (status: 'POSTED' | 'VOID') =>
    count(tms, 'charges', `dataset = 'hanse' AND reference = '${DEMO_SHIPMENT}' AND status = '${status}'`);

  it('over two rehearsals: keeps the charges, voids each once, and counts them right', async () => {
    const first = await postFees('r1');
    expect(first.map((post) => post.status)).toEqual([201, 201, 201]);
    expect(await demoCharges('POSTED')).toBe(3);

    expect(await reset()).toMatchObject({ charges: 6, voidedCharges: 3 });
    expect(await demoCharges('POSTED')).toBe(0);
    expect(await demoCharges('VOID')).toBe(3);
    const voidedOnce = (await demoShipment()).charges;
    expect(voidedOnce.map((charge) => charge.chargeId)).toEqual(first.map((post) => post.charge.chargeId));
    expect(voidedOnce.every((charge) => charge.voidReason === RESET_VOID_REASON)).toBe(true);

    // The first rehearsal's keys stay used: replayed, they post nothing. This is why the fee's key must change.
    const replayed = await postFees('r1');
    expect(replayed.map((post) => post.status)).toEqual([200, 200, 200]);
    expect(await demoCharges('POSTED')).toBe(0);

    // The next rehearsal's keys differ (the fee rule counts one voided fee per container now), so it posts.
    const second = await postFees('r2');
    expect(second.map((post) => post.status)).toEqual([201, 201, 201]);
    expect(await demoCharges('POSTED')).toBe(3);
    expect(await demoCharges('VOID')).toBe(3);

    // Only the charges still POSTED are voided: the first rehearsal's are not voided a second time.
    expect(await reset()).toMatchObject({ charges: 6, voidedCharges: 3 });
    expect(await demoCharges('POSTED')).toBe(0);
    expect(await demoCharges('VOID')).toBe(6);
    const shipment = await demoShipment();
    expect(shipment.charges.map((charge) => charge.chargeId)).toEqual([
      ...first.map((post) => post.charge.chargeId),
      ...second.map((post) => post.charge.chargeId),
    ]);
    // What the fee rule will read on each container in the third rehearsal: two voided re-weigh fees.
    for (const container of shipment.containers) {
      const voided = shipment.charges.filter(
        (charge) =>
          charge.containerNo === container.containerNo &&
          charge.chargeType === 'REWEIGH_FEE' &&
          charge.voidedAt !== null,
      );
      expect(voided, container.containerNo).toHaveLength(2);
    }
    expect(
      (await changeLog({ reference: DEMO_SHIPMENT })).filter((entry) => entry.operation === 'charge.voided'),
    ).toHaveLength(6);

    // The seed's charges are the seed's after both resets: five posted, one void.
    expect(await count(tms, 'charges', "dataset = 'hanse' AND charge_id LIKE 'chg_seed_%'")).toBe(6);
    expect(
      await count(tms, 'charges', "dataset = 'hanse' AND charge_id LIKE 'chg_seed_%' AND status = 'POSTED'"),
    ).toBe(5);
  });

  it('records each void with the charge before and after, the shipment and the admin as the actor', async () => {
    const [posted] = await postFees('r1');
    if (posted === undefined) throw new Error('no fee was posted');
    await reset();

    const voids = (await changeLog({ reference: DEMO_SHIPMENT })).filter(
      (entry) => entry.operation === 'charge.voided',
    );
    expect(voids[0]).toMatchObject({
      reference: DEMO_SHIPMENT,
      clientRef: null,
      actor: 'hanse-presenter',
      before: { chargeId: posted.charge.chargeId, status: 'POSTED', voidedAt: null, voidReason: null },
      after: { chargeId: posted.charge.chargeId, status: 'VOID', voidReason: RESET_VOID_REASON },
    });
    // The voids close the earlier rehearsal: the next one does not see them.
    expect(await changeLog({ reference: DEMO_SHIPMENT, sinceLastReset: 'true' })).toEqual([]);
  });

  it('voids nothing and changes no charge when there is nothing to void', async () => {
    const before = await tms.pg.query('SELECT * FROM charges ORDER BY dataset, charge_id');
    expect(await reset()).toMatchObject({ voidedCharges: 0 });
    expect((await tms.pg.query('SELECT * FROM charges ORDER BY dataset, charge_id')).rows).toEqual(
      before.rows,
    );
    expect(await count(tms, 'change_log', "operation = 'charge.voided'")).toBe(0);
  });

  it('keeps a shipment that carries a charge even when the seed no longer has it', async () => {
    await postFees('r1');
    const seed = bundledSeed('hanse');
    if (seed === undefined) throw new Error('no hanse seed');
    // HF-SEA-10022 carries no charge and goes; HF-SEA-10023 carries the fees and stays.
    const trimmed = {
      ...seed,
      shipments: seed.shipments.filter(
        (shipment) => shipment.reference !== DEMO_SHIPMENT && shipment.reference !== 'HF-SEA-10022',
      ),
    };
    const ctx = { dataset: 'hanse', actor: 'test', newId: (prefix: string) => `${prefix}_${randomUUID()}` };

    const result = await resetDataset(tms.db, ctx, trimmed);
    expect(result.body).toMatchObject({ shipments: 10, voidedCharges: 3 });
    expect(await count(tms, 'shipments', "dataset = 'hanse' AND reference = 'HF-SEA-10022'")).toBe(0);
    expect(await count(tms, 'shipments', `dataset = 'hanse' AND reference = '${DEMO_SHIPMENT}'`)).toBe(1);
    expect(await demoCharges('VOID')).toBe(3);
  });
});
