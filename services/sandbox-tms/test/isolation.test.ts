import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ChangeLogSchema, FaultListSchema, ShipmentSchema } from '../src/schemas.ts';
import type { Claims, Harness } from './helpers.ts';
import {
  count,
  createHarness,
  DEMO_SHIPMENT,
  hanse,
  hanseAdmin,
  northwind,
  northwindAdmin,
  token,
} from './helpers.ts';

let tms: Harness;
beforeAll(async () => {
  tms = await createHarness();
});
beforeEach(() => tms.fresh());
afterAll(() => tms.close());

const NORTHWIND_SHIPMENT = 'NW-OCN-2203';

async function shipment(reference: string, claims: Claims) {
  const response = await tms.call('GET', `/shipments/${reference}`, { claims });
  return ShipmentSchema.parse(response.body);
}

async function firstContainer(reference: string, claims: Claims) {
  const container = (await shipment(reference, claims)).containers[0];
  if (container === undefined) throw new Error(`${reference} has no container`);
  return container;
}

/**
 * Gives Northwind a shipment with the same reference and the same container numbers as Hanse's demo shipment.
 * With identical keys in both datasets, only the dataset column can keep the two apart.
 */
async function cloneDemoShipmentIntoNorthwind(): Promise<void> {
  await tms.pg.exec(`
    INSERT INTO shipments (dataset, reference, status, consignee_code, carrier_scac, origin_port, destination_port,
                           vessel, voyage, eta, goods_description)
      SELECT 'northwind', reference, status, 'PUGETO', 'CSML', origin_port, destination_port, vessel, voyage, eta,
             goods_description
        FROM shipments WHERE dataset = 'hanse' AND reference = '${DEMO_SHIPMENT}';
    INSERT INTO containers (dataset, reference, container_no, iso_type, declared_kg, corrected_kg, seal_no)
      SELECT 'northwind', reference, container_no, iso_type, declared_kg, corrected_kg, seal_no
        FROM containers WHERE dataset = 'hanse' AND reference = '${DEMO_SHIPMENT}';
  `);
}

describe('a token for one dataset cannot read the other', () => {
  it('gets 404 for the other dataset shipments, container events and changes', async () => {
    const container = await firstContainer(DEMO_SHIPMENT, hanse);
    await tms.call('POST', '/exceptions', {
      claims: hanse,
      body: {
        reference: DEMO_SHIPMENT,
        kind: 'OTHER',
        summary: 's',
        evidence: [],
        clientRef: 'hanse-only-ref',
      },
    });

    const reads: [string, Claims][] = [
      [`/shipments/${DEMO_SHIPMENT}`, northwind],
      [`/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/events`, northwind],
      ['/changes/hanse-only-ref', northwind],
      [`/shipments/${NORTHWIND_SHIPMENT}`, hanse],
    ];
    for (const [path, claims] of reads) {
      expect((await tms.call('GET', path, { claims })).status, path).toBe(404);
    }
    // The same paths do exist for the dataset that owns them.
    expect((await tms.call('GET', `/shipments/${DEMO_SHIPMENT}`, { claims: hanse })).status).toBe(200);
    expect((await tms.call('GET', '/changes/hanse-only-ref', { claims: hanse })).status).toBe(200);
    expect((await tms.call('GET', `/shipments/${NORTHWIND_SHIPMENT}`, { claims: northwind })).status).toBe(
      200,
    );
  });

  it('sees only its own change log, even as admin', async () => {
    await tms.call('POST', `/shipments/${DEMO_SHIPMENT}/cancel`, { claims: hanse, body: { reason: 'test' } });
    const response = await tms.call('GET', '/admin/change-log', { claims: northwindAdmin });
    const entries = ChangeLogSchema.parse(response.body).entries;
    expect(entries.map((entry) => entry.operation)).toEqual(['admin.reset']);
    const filtered = await tms.call('GET', '/admin/change-log', {
      claims: northwindAdmin,
      query: { reference: DEMO_SHIPMENT },
    });
    expect(ChangeLogSchema.parse(filtered.body).entries).toEqual([]);
  });
});

describe('a token for one dataset cannot write the other', () => {
  it('gets 404 on every write against the other dataset, and nothing changes', async () => {
    const container = await firstContainer(DEMO_SHIPMENT, hanse);
    const before = await shipment(DEMO_SHIPMENT, hanse);

    const writes: [string, unknown][] = [
      [
        '/exceptions',
        { reference: DEMO_SHIPMENT, kind: 'OTHER', summary: 's', evidence: [], clientRef: 'nw:1' },
      ],
      [
        `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`,
        { declaredKg: container.declaredKg, correctedKg: 9999, clientRef: 'nw:2' },
      ],
      [
        '/charges',
        {
          reference: DEMO_SHIPMENT,
          containerNo: container.containerNo,
          chargeType: 'HANDLING',
          amountMinor: 999,
          currency: 'USD',
          idempotencyKey: 'nw:3',
        },
      ],
      ['/charges/chg_seed_0006/void', { reason: 'not mine', idempotencyKey: 'nw:4' }],
      [`/shipments/${DEMO_SHIPMENT}/cancel`, { reason: 'not mine' }],
    ];
    for (const [path, body] of writes) {
      expect((await tms.call('POST', path, { claims: northwind, body })).status, path).toBe(404);
    }

    expect(await shipment(DEMO_SHIPMENT, hanse)).toEqual(before);
    expect(await count(tms, 'exceptions')).toBe(0);
    expect(await count(tms, 'charges', "charge_id = 'chg_seed_0006' AND status = 'POSTED'")).toBe(1);
    expect(await count(tms, 'change_log', "operation NOT IN ('admin.reset')")).toBe(0);
  });

  it('keeps identical keys apart: same reference, same container numbers, same charge id', async () => {
    await cloneDemoShipmentIntoNorthwind();
    const container = await firstContainer(DEMO_SHIPMENT, northwind);
    const hanseBefore = await shipment(DEMO_SHIPMENT, hanse);

    const corrected = await tms.call(
      'POST',
      `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`,
      {
        claims: northwind,
        body: { declaredKg: container.declaredKg, correctedKg: 7777, clientRef: 'shared-ref' },
      },
    );
    expect(corrected.status).toBe(200);
    const cancelled = await tms.call('POST', `/shipments/${DEMO_SHIPMENT}/cancel`, {
      claims: northwind,
      body: { reason: 'northwind only' },
    });
    expect(cancelled.status).toBe(200);
    // chg_seed_0001 exists in both seeds, on different shipments.
    const voided = await tms.call('POST', '/charges/chg_seed_0001/void', {
      claims: northwind,
      body: { reason: 'northwind only', idempotencyKey: 'shared-key' },
    });
    expect(voided.status).toBe(200);

    expect(await shipment(DEMO_SHIPMENT, hanse)).toEqual(hanseBefore);
    expect(
      await count(tms, 'charges', "dataset = 'hanse' AND charge_id = 'chg_seed_0001' AND status = 'POSTED'"),
    ).toBe(1);
    expect(
      await count(
        tms,
        'charges',
        "dataset = 'northwind' AND charge_id = 'chg_seed_0001' AND status = 'VOID'",
      ),
    ).toBe(1);
    expect(await count(tms, 'change_log', "dataset = 'hanse' AND operation <> 'admin.reset'")).toBe(0);

    // References are per dataset: Hanse can still use the ones Northwind just used.
    const hanseContainer = await firstContainer(DEMO_SHIPMENT, hanse);
    const hanseCorrection = await tms.call(
      'POST',
      `/shipments/${DEMO_SHIPMENT}/containers/${hanseContainer.containerNo}/weight`,
      {
        claims: hanse,
        body: { declaredKg: hanseContainer.declaredKg, correctedKg: 6930, clientRef: 'shared-ref' },
      },
    );
    expect(hanseCorrection.status).toBe(200);
    expect((await firstContainer(DEMO_SHIPMENT, northwind)).correctedKg).toBe(7777);
  });

  it('keeps the fault switch and the reset inside the dataset of the admin token', async () => {
    await tms.call('PUT', '/admin/faults', {
      claims: northwindAdmin,
      body: { operation: 'correctWeight', mode: 'commit_then_drop_response', remaining: 1 },
    });
    const hanseFaults = await tms.call('GET', '/admin/faults', { claims: hanseAdmin });
    expect(FaultListSchema.parse(hanseFaults.body).faults).toEqual([]);

    const container = await firstContainer(DEMO_SHIPMENT, hanse);
    const correction = await tms.call(
      'POST',
      `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`,
      { claims: hanse, body: { declaredKg: container.declaredKg, correctedKg: 6930, clientRef: 'h:1' } },
    );
    expect(correction.status).toBe(200);

    expect((await tms.call('POST', '/admin/reset', { claims: northwindAdmin })).status).toBe(200);
    expect((await firstContainer(DEMO_SHIPMENT, hanse)).correctedKg).toBe(6930);
  });

  it('gives a token for a dataset that does not exist nothing at all', async () => {
    const stranger = token('acme', ['tms/access', 'tms/admin']);
    expect((await tms.call('GET', `/shipments/${DEMO_SHIPMENT}`, { claims: stranger })).status).toBe(404);
    expect((await tms.call('POST', '/admin/reset', { claims: stranger })).status).toBe(404);
    const log = await tms.call('GET', '/admin/change-log', { claims: stranger });
    expect(ChangeLogSchema.parse(log.body).entries).toEqual([]);
  });
});

describe('isolation is structural', () => {
  it('scopes every statement the service issues by the dataset parameter', async () => {
    const container = await firstContainer(DEMO_SHIPMENT, hanse);
    tms.db.statements.length = 0;

    // One call of every operation, tool and admin.
    const base = `/shipments/${DEMO_SHIPMENT}`;
    await tms.call('GET', base, { claims: hanse });
    await tms.call('GET', `${base}/containers/${container.containerNo}/events`, { claims: hanse });
    await tms.call('PUT', '/admin/faults', {
      claims: hanseAdmin,
      body: { operation: 'postCharge', mode: 'commit_then_drop_response', remaining: 1 },
    });
    await tms.call('POST', '/exceptions', {
      claims: hanse,
      body: { reference: DEMO_SHIPMENT, kind: 'OTHER', summary: 's', evidence: ['e'], clientRef: 'tour:1' },
    });
    await tms.call('POST', `${base}/containers/${container.containerNo}/weight`, {
      claims: hanse,
      body: { declaredKg: container.declaredKg, correctedKg: 6930, clientRef: 'tour:2' },
    });
    await tms.call('POST', '/charges', {
      claims: hanse,
      body: {
        reference: DEMO_SHIPMENT,
        containerNo: container.containerNo,
        chargeType: 'HANDLING',
        amountMinor: 6500,
        currency: 'EUR',
        idempotencyKey: 'tour:3',
      },
    });
    await tms.call('POST', '/charges/chg_seed_0006/void', {
      claims: hanse,
      body: { reason: 'tour', idempotencyKey: 'tour:4' },
    });
    await tms.call('GET', '/changes/tour:2', { claims: hanse });
    await tms.call('POST', `${base}/cancel`, { claims: hanse, body: { reason: 'tour' } });
    await tms.call('GET', '/admin/faults', { claims: hanseAdmin });
    await tms.call('GET', '/admin/change-log', {
      claims: hanseAdmin,
      query: { reference: DEMO_SHIPMENT, sinceLastReset: 'true' },
    });
    await tms.call('POST', '/admin/reset', { claims: hanseAdmin });

    expect(tms.db.statements.length).toBeGreaterThan(40);
    const unscoped = tms.db.statements.filter((sql) => !sql.includes(':dataset'));
    expect(unscoped).toEqual([]);
  });

  it('cannot link rows across datasets: the foreign keys include the dataset', async () => {
    const insert = tms.pg.query(
      `INSERT INTO containers (dataset, reference, container_no, iso_type, declared_kg, seal_no)
       VALUES ('northwind', '${DEMO_SHIPMENT}', 'CSMU1234560', '22G1', 1000, 'NW1')`,
    );
    await expect(insert).rejects.toThrow(/foreign key/i);
  });

  it('has the dataset column on every table that holds data', async () => {
    const result = await tms.pg.query<{ table_name: string }>(
      `SELECT t.table_name
         FROM information_schema.tables t
        WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND t.table_name <> 'schema_migrations'
          AND NOT EXISTS (
            SELECT 1 FROM information_schema.columns c
             WHERE c.table_schema = t.table_schema AND c.table_name = t.table_name AND c.column_name = 'dataset')`,
    );
    expect(result.rows).toEqual([]);
  });
});
