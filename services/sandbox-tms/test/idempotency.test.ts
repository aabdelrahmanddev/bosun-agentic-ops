import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db, Queryable } from '../src/db.ts';
import { correctWeight } from '../src/operations/correct-weight.ts';
import { ChangeSchema, ChargeResultSchema, ShipmentSchema } from '../src/schemas.ts';
import type { Harness } from './helpers.ts';
import { count, createHarness, DEMO_SHIPMENT, hanse } from './helpers.ts';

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

const demoCharges = () => count(tms, 'charges', `reference = '${DEMO_SHIPMENT}'`);
const demoChanges = (operation: string) =>
  count(tms, 'change_log', `reference = '${DEMO_SHIPMENT}' AND operation = '${operation}'`);

describe('postCharge is natively idempotent', () => {
  async function fee(idempotencyKey: string) {
    return {
      reference: DEMO_SHIPMENT,
      containerNo: (await demoContainer()).containerNo,
      chargeType: 'REWEIGH_FEE',
      amountMinor: 18000,
      currency: 'EUR',
      idempotencyKey,
    };
  }

  it('returns the original charge with 200 on a repeat and creates nothing', async () => {
    const body = await fee('run-7:post-fees:1');
    const first = await tms.call('POST', '/charges', { claims: hanse, body });
    const second = await tms.call('POST', '/charges', { claims: hanse, body });

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(await demoCharges()).toBe(1);
    expect(await demoChanges('postCharge')).toBe(1);
  });

  it('answers 422 for the same key with a different body and creates nothing', async () => {
    const body = await fee('run-7:post-fees:2');
    const first = await tms.call('POST', '/charges', { claims: hanse, body });
    const changed = await tms.call('POST', '/charges', {
      claims: hanse,
      body: { ...body, amountMinor: 54000 },
    });

    expect(changed.status).toBe(422);
    expect(changed.body).toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
      changeId: ChargeResultSchema.parse(first.body).changeId,
    });
    expect(await demoCharges()).toBe(1);
  });

  it('gives each key its own charge: three keys, three charges', async () => {
    for (const key of ['run-7:fee:a', 'run-7:fee:b', 'run-7:fee:c']) {
      expect((await tms.call('POST', '/charges', { claims: hanse, body: await fee(key) })).status).toBe(201);
    }
    expect(await demoCharges()).toBe(3);
  });

  it('replays the original result even after the charge has been voided', async () => {
    const body = await fee('run-7:post-fees:3');
    const first = ChargeResultSchema.parse(
      (await tms.call('POST', '/charges', { claims: hanse, body })).body,
    );
    await tms.call('POST', `/charges/${first.chargeId}/void`, {
      claims: hanse,
      body: { reason: 'posted twice by mistake', idempotencyKey: 'run-7:void:1' },
    });

    const replay = await tms.call('POST', '/charges', { claims: hanse, body });
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first);
    expect(await demoCharges()).toBe(1);
  });
});

describe('voidCharge is natively idempotent', () => {
  const body = { reason: 'Fee waived by operations', idempotencyKey: 'run-7:void:2' };

  it('returns the original result on a repeat and records one change', async () => {
    const first = await tms.call('POST', '/charges/chg_seed_0006/void', { claims: hanse, body });
    const second = await tms.call('POST', '/charges/chg_seed_0006/void', { claims: hanse, body });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(await count(tms, 'change_log', "operation = 'voidCharge'")).toBe(1);
  });

  it('answers 422 for the same key with a different reason or a different charge', async () => {
    await tms.call('POST', '/charges/chg_seed_0006/void', { claims: hanse, body });
    const otherReason = await tms.call('POST', '/charges/chg_seed_0006/void', {
      claims: hanse,
      body: { ...body, reason: 'something else' },
    });
    expect(otherReason.status).toBe(422);

    const otherCharge = await tms.call('POST', '/charges/chg_seed_0004/void', { claims: hanse, body });
    expect(otherCharge.status).toBe(422);
    expect(await count(tms, 'charges', "charge_id = 'chg_seed_0004' AND status = 'VOID'")).toBe(0);
  });
});

describe('correctWeight has no native idempotency, and still applies a clientRef only once', () => {
  it('answers 409 with the existing change id on a repeat and records one change', async () => {
    const container = await demoContainer();
    const path = `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`;
    const body = { declaredKg: container.declaredKg, correctedKg: 6930, clientRef: 'run-7:correct:1' };

    const first = await tms.call('POST', path, { claims: hanse, body });
    const second = await tms.call('POST', path, { claims: hanse, body });

    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    const found = ChangeSchema.parse(
      (await tms.call('GET', `/changes/${body.clientRef}`, { claims: hanse })).body,
    );
    expect(second.body).toMatchObject({ code: 'CLIENT_REF_ALREADY_USED', changeId: found.changeId });
    expect(await demoChanges('correctWeight')).toBe(1);
  });

  it('refuses a used clientRef on another container too, and leaves that container alone', async () => {
    const [first, second] = [await demoContainer(0), await demoContainer(1)];
    const clientRef = 'run-7:correct:2';
    await tms.call('POST', `/shipments/${DEMO_SHIPMENT}/containers/${first.containerNo}/weight`, {
      claims: hanse,
      body: { declaredKg: first.declaredKg, correctedKg: 6930, clientRef },
    });
    const reused = await tms.call(
      'POST',
      `/shipments/${DEMO_SHIPMENT}/containers/${second.containerNo}/weight`,
      {
        claims: hanse,
        body: { declaredKg: second.declaredKg, correctedKg: 6050, clientRef },
      },
    );

    expect(reused.status).toBe(409);
    expect((await demoContainer(1)).correctedKg).toBeNull();
  });

  it('shares one namespace between clientRef and idempotencyKey', async () => {
    const container = await demoContainer();
    const reference = 'run-7:shared';
    await tms.call('POST', `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`, {
      claims: hanse,
      body: { declaredKg: container.declaredKg, correctedKg: 6930, clientRef: reference },
    });

    const asKey = await tms.call('POST', '/charges', {
      claims: hanse,
      body: {
        reference: DEMO_SHIPMENT,
        containerNo: container.containerNo,
        chargeType: 'REWEIGH_FEE',
        amountMinor: 18000,
        currency: 'EUR',
        idempotencyKey: reference,
      },
    });
    expect(asKey.status).toBe(422);
    expect(await demoCharges()).toBe(0);

    const asExceptionRef = await tms.call('POST', '/exceptions', {
      claims: hanse,
      body: { reference: DEMO_SHIPMENT, kind: 'OTHER', summary: 's', evidence: [], clientRef: reference },
    });
    expect(asExceptionRef.status).toBe(409);
    expect(await count(tms, 'exceptions')).toBe(0);
  });

  it('rolls the change back when the reference turns out to be taken at commit time', async () => {
    // PGlite has one connection, so two transactions cannot really race. The race is staged instead: the
    // lookup that normally finds the earlier change is made to see nothing, as it would if the other
    // transaction had not committed yet, and the insert into the change log then meets the unique constraint.
    const container = await demoContainer();
    const input = {
      reference: DEMO_SHIPMENT,
      containerNo: container.containerNo,
      declaredKg: container.declaredKg,
      correctedKg: 6930,
      clientRef: 'run-7:race',
    };
    const ctx = {
      dataset: 'hanse',
      actor: 'racer',
      newId: () => `log_race_${Math.random().toString(36).slice(2)}`,
    };
    await correctWeight(tms.db, ctx, input);

    const blind = (inner: Queryable): Queryable => ({
      query: (sql, params) =>
        sql.includes('FROM change_log WHERE dataset = :dataset AND client_ref = :client_ref')
          ? Promise.resolve([])
          : inner.query(sql, params),
    });
    const racingDb: Db = {
      query: (sql, params) => tms.db.query(sql, params),
      transaction: (work) => tms.db.transaction((tx) => work(blind(tx))),
    };

    await expect(correctWeight(racingDb, ctx, { ...input, correctedKg: 7000 })).rejects.toMatchObject({
      status: 409,
      code: 'CLIENT_REF_ALREADY_USED',
    });
    expect((await demoContainer()).correctedKg).toBe(6930);
    expect(await demoChanges('correctWeight')).toBe(1);
  });

  it('enforces the single use of a reference in the database itself', async () => {
    const insert = (id: string) =>
      tms.pg.query(
        `INSERT INTO change_log (dataset, id, operation, client_ref, actor) VALUES ('hanse', $1, 'correctWeight', 'dup', 'x')`,
        [id],
      );
    await insert('log_a');
    await expect(insert('log_b')).rejects.toThrow(/unique/i);
  });
});
