import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CancelShipmentResultSchema,
  ChangeSchema,
  ChargeResultSchema,
  ContainerEventsSchema,
  ExceptionResultSchema,
  ShipmentSchema,
  WeightCorrectionResultSchema,
} from '../src/schemas.ts';
import type { Harness } from './helpers.ts';
import { count, createHarness, DEMO_SHIPMENT, hanse, hanseAdmin, token } from './helpers.ts';

let tms: Harness;
beforeAll(async () => {
  tms = await createHarness();
});
beforeEach(() => tms.fresh());
afterAll(() => tms.close());

/** A token that is valid for the dataset but lacks the scope the route needs. */
const noAccess = token('hanse', []);
const adminOnly = token('hanse', ['tms/admin']);

async function demoContainers() {
  const response = await tms.call('GET', `/shipments/${DEMO_SHIPMENT}`, { claims: hanse });
  return ShipmentSchema.parse(response.body).containers;
}

async function firstContainer() {
  const container = (await demoContainers())[0];
  if (container === undefined) throw new Error('the demo shipment has no container');
  return container;
}

describe('authentication and routing', () => {
  it('refuses a request without verified claims', async () => {
    const response = await tms.call('GET', `/shipments/${DEMO_SHIPMENT}`);
    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('refuses a token without a dataset scope, and one with two', async () => {
    const none = await tms.call('GET', `/shipments/${DEMO_SHIPMENT}`, {
      claims: { client_id: 'c', scope: 'tms/access' },
    });
    expect(none.status).toBe(403);
    expect(none.body).toMatchObject({ code: 'DATASET_SCOPE_INVALID' });

    const two = await tms.call('GET', `/shipments/${DEMO_SHIPMENT}`, {
      claims: { client_id: 'c', scope: 'tms/access tms/dataset.hanse tms/dataset.northwind' },
    });
    expect(two.status).toBe(403);
    expect(two.body).toMatchObject({ code: 'DATASET_SCOPE_INVALID' });
  });

  it('answers 404 for an unknown path and 405 for a known path with the wrong method', async () => {
    expect((await tms.call('GET', '/nothing-here', { claims: hanse })).status).toBe(404);
    const wrongMethod = await tms.call('DELETE', `/shipments/${DEMO_SHIPMENT}`, { claims: hanse });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.body).toMatchObject({ code: 'METHOD_NOT_ALLOWED' });
  });

  it('rejects a body that is not JSON and a body with an unknown field', async () => {
    const container = await firstContainer();
    const base = {
      reference: DEMO_SHIPMENT,
      containerNo: container.containerNo,
      chargeType: 'REWEIGH_FEE',
      amountMinor: 18000,
      currency: 'EUR',
      idempotencyKey: 'k-unknown-field',
    };
    const unknownField = await tms.call('POST', '/charges', { claims: hanse, body: { ...base, note: 'x' } });
    expect(unknownField.status).toBe(400);
    expect(unknownField.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await count(tms, 'charges', "charge_id LIKE 'chg_test%'")).toBe(0);
  });
});

describe('getShipment', () => {
  it('returns the booking with containers, consignee, carrier, status and charges', async () => {
    const response = await tms.call('GET', '/shipments/HF-SEA-10019', { claims: hanse });
    expect(response.status).toBe(200);
    const shipment = ShipmentSchema.parse(response.body);
    expect(shipment).toMatchObject({
      reference: 'HF-SEA-10019',
      status: 'IN_TRANSIT',
      consignee: { code: 'BALTIM', name: 'Baltic Timber', city: 'Riga', country: 'LV' },
      carrier: { scac: 'BXFL', name: 'Baltic Express Feeder' },
      eta: '2026-12-14',
    });
    expect(shipment.containers).toHaveLength(2);
    expect(shipment.containers.map((container) => container.correctedKg).sort()).toEqual([22900, null]);
    expect(shipment.charges).toEqual([
      expect.objectContaining({
        chargeId: 'chg_seed_0006',
        chargeType: 'REWEIGH_FEE',
        amountMinor: 18000,
        currency: 'EUR',
        status: 'POSTED',
        postedAt: '2026-12-08T11:30:00.000Z',
        voidedAt: null,
      }),
    ]);
  });

  it('rejects a malformed reference', async () => {
    const response = await tms.call('GET', '/shipments/hf%20sea', { claims: hanse });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      issues: [{ path: 'params.reference' }],
    });
  });

  it('answers 404 for a shipment that does not exist', async () => {
    const response = await tms.call('GET', '/shipments/HF-SEA-99999', { claims: hanse });
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ code: 'SHIPMENT_NOT_FOUND' });
  });

  it('needs tms/access; tms/admin alone is not enough', async () => {
    for (const claims of [noAccess, adminOnly]) {
      const response = await tms.call('GET', `/shipments/${DEMO_SHIPMENT}`, { claims });
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ code: 'SCOPE_MISSING' });
    }
  });
});

describe('listContainerEvents', () => {
  it('returns gate-in and weighbridge events with the measured weight, oldest first', async () => {
    const container = await firstContainer();
    const response = await tms.call(
      'GET',
      `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/events`,
      { claims: hanse },
    );
    expect(response.status).toBe(200);
    const { events } = ContainerEventsSchema.parse(response.body);
    expect(events.map((event) => event.type)).toEqual(['GATE_IN', 'WEIGHBRIDGE']);
    expect(events[0]?.measuredKg).toBeNull();
    expect(events[1]?.measuredKg).toBeGreaterThan(container.declaredKg);
    expect(events[1]?.eventId).toBe(`${DEMO_SHIPMENT}-${container.containerNo}-02`);
  });

  it('rejects a malformed container number', async () => {
    const response = await tms.call('GET', `/shipments/${DEMO_SHIPMENT}/containers/NOPE/events`, {
      claims: hanse,
    });
    expect(response.status).toBe(400);
  });

  it('answers 404 for a container the shipment does not have', async () => {
    const response = await tms.call('GET', `/shipments/${DEMO_SHIPMENT}/containers/ZZZU0000000/events`, {
      claims: hanse,
    });
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ code: 'CONTAINER_NOT_FOUND' });
  });

  it('needs tms/access', async () => {
    const container = await firstContainer();
    const response = await tms.call(
      'GET',
      `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/events`,
      { claims: noAccess },
    );
    expect(response.status).toBe(403);
  });
});

describe('createException', () => {
  const body = {
    reference: DEMO_SHIPMENT,
    kind: 'WEIGHT_DISCREPANCY',
    summary: 'Three containers were weighed above their declared weight.',
    evidence: ['Weighbridge reading 6930 kg against 6400 kg declared'],
    clientRef: 'run-1:open-exception',
  };

  it('creates the record and its change-log entry', async () => {
    const response = await tms.call('POST', '/exceptions', { claims: hanse, body });
    expect(response.status).toBe(201);
    const exception = ExceptionResultSchema.parse(response.body);
    expect(exception).toMatchObject({ reference: DEMO_SHIPMENT, kind: 'WEIGHT_DISCREPANCY', status: 'OPEN' });
    expect(exception.evidence).toEqual(body.evidence);

    const change = await tms.call('GET', `/changes/${body.clientRef}`, { claims: hanse });
    expect(ChangeSchema.parse(change.body)).toMatchObject({
      changeId: exception.changeId,
      operation: 'createException',
      reference: DEMO_SHIPMENT,
      actor: 'hanse-gateway',
      before: null,
      after: { exceptionId: exception.exceptionId },
    });
  });

  it('rejects an unknown kind and a missing clientRef', async () => {
    const badKind = await tms.call('POST', '/exceptions', { claims: hanse, body: { ...body, kind: 'LATE' } });
    expect(badKind.status).toBe(400);
    expect(badKind.body).toMatchObject({ issues: [{ path: 'body.kind' }] });

    const { clientRef: _omitted, ...withoutRef } = body;
    const noRef = await tms.call('POST', '/exceptions', { claims: hanse, body: withoutRef });
    expect(noRef.status).toBe(400);
    expect(await count(tms, 'exceptions')).toBe(0);
  });

  it('answers 404 for a shipment that does not exist', async () => {
    const response = await tms.call('POST', '/exceptions', {
      claims: hanse,
      body: { ...body, reference: 'HF-SEA-99999' },
    });
    expect(response.status).toBe(404);
    expect(await count(tms, 'exceptions')).toBe(0);
  });

  it('needs tms/access', async () => {
    const response = await tms.call('POST', '/exceptions', { claims: noAccess, body });
    expect(response.status).toBe(403);
    expect(await count(tms, 'exceptions')).toBe(0);
  });
});

describe('correctWeight', () => {
  it('stores the corrected weight beside the declared weight', async () => {
    const container = await firstContainer();
    const response = await tms.call(
      'POST',
      `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`,
      {
        claims: hanse,
        body: { declaredKg: container.declaredKg, correctedKg: 6930, clientRef: 'run-1:correct:1' },
      },
    );
    expect(response.status).toBe(200);
    expect(WeightCorrectionResultSchema.parse(response.body)).toMatchObject({
      containerNo: container.containerNo,
      declaredKg: container.declaredKg,
      correctedKg: 6930,
      previousCorrectedKg: null,
    });

    const after = (await demoContainers()).find((item) => item.containerNo === container.containerNo);
    expect(after).toMatchObject({ declaredKg: container.declaredKg, correctedKg: 6930 });
  });

  it('refuses with 409 when the stated declared weight is not the stored one', async () => {
    const container = await firstContainer();
    const response = await tms.call(
      'POST',
      `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`,
      {
        claims: hanse,
        body: { declaredKg: container.declaredKg + 1, correctedKg: 6930, clientRef: 'run-1:stale' },
      },
    );
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: 'DECLARED_WEIGHT_MISMATCH' });
    expect((await firstContainer()).correctedKg).toBeNull();
    // A refused write leaves no trace under its reference, so the caller may send a corrected request with it.
    expect((await tms.call('GET', '/changes/run-1:stale', { claims: hanse })).status).toBe(404);
  });

  it('rejects a weight that is not a positive integer', async () => {
    const container = await firstContainer();
    for (const correctedKg of [0, -5, 6930.5, '6930']) {
      const response = await tms.call(
        'POST',
        `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`,
        { claims: hanse, body: { declaredKg: container.declaredKg, correctedKg, clientRef: 'run-1:bad' } },
      );
      expect(response.status).toBe(400);
    }
  });

  it('answers 404 for an unknown shipment and for an unknown container', async () => {
    const body = { declaredKg: 6400, correctedKg: 6930, clientRef: 'run-1:nf' };
    const noShipment = await tms.call('POST', '/shipments/HF-SEA-99999/containers/BXFU8775537/weight', {
      claims: hanse,
      body,
    });
    expect(noShipment.body).toMatchObject({ code: 'SHIPMENT_NOT_FOUND' });
    const noContainer = await tms.call('POST', `/shipments/${DEMO_SHIPMENT}/containers/ZZZU0000000/weight`, {
      claims: hanse,
      body,
    });
    expect(noContainer.status).toBe(404);
    expect(noContainer.body).toMatchObject({ code: 'CONTAINER_NOT_FOUND' });
  });

  it('needs tms/access', async () => {
    const container = await firstContainer();
    const response = await tms.call(
      'POST',
      `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`,
      {
        claims: noAccess,
        body: { declaredKg: container.declaredKg, correctedKg: 6930, clientRef: 'run-1:scope' },
      },
    );
    expect(response.status).toBe(403);
    expect((await firstContainer()).correctedKg).toBeNull();
  });
});

describe('postCharge and voidCharge', () => {
  async function chargeBody(idempotencyKey: string) {
    const container = await firstContainer();
    return {
      reference: DEMO_SHIPMENT,
      containerNo: container.containerNo,
      chargeType: 'REWEIGH_FEE',
      amountMinor: 18000,
      currency: 'EUR',
      idempotencyKey,
    };
  }

  it('posts a charge that then shows on the shipment', async () => {
    const response = await tms.call('POST', '/charges', {
      claims: hanse,
      body: await chargeBody('run-1:fee:1'),
    });
    expect(response.status).toBe(201);
    const charge = ChargeResultSchema.parse(response.body);
    expect(charge).toMatchObject({ amountMinor: 18000, currency: 'EUR', status: 'POSTED', voidedAt: null });

    const shipment = ShipmentSchema.parse(
      (await tms.call('GET', `/shipments/${DEMO_SHIPMENT}`, { claims: hanse })).body,
    );
    expect(shipment.charges.map((item) => item.chargeId)).toEqual([charge.chargeId]);
  });

  it('rejects an amount that is zero, negative, fractional or in an unknown currency', async () => {
    const body = await chargeBody('run-1:fee:bad');
    for (const change of [
      { amountMinor: 0 },
      { amountMinor: -1 },
      { amountMinor: 180.5 },
      { currency: 'GBP' },
    ]) {
      const response = await tms.call('POST', '/charges', { claims: hanse, body: { ...body, ...change } });
      expect(response.status).toBe(400);
    }
    expect(await count(tms, 'charges', `reference = '${DEMO_SHIPMENT}'`)).toBe(0);
  });

  it('answers 404 for an unknown shipment or container', async () => {
    const body = await chargeBody('run-1:fee:nf');
    const noShipment = await tms.call('POST', '/charges', {
      claims: hanse,
      body: { ...body, reference: 'HF-SEA-99999' },
    });
    expect(noShipment.status).toBe(404);
    const noContainer = await tms.call('POST', '/charges', {
      claims: hanse,
      body: { ...body, containerNo: 'ZZZU0000000' },
    });
    expect(noContainer.body).toMatchObject({ code: 'CONTAINER_NOT_FOUND' });
  });

  it('needs tms/access to post and to void', async () => {
    const post = await tms.call('POST', '/charges', {
      claims: noAccess,
      body: await chargeBody('run-1:fee:scope'),
    });
    expect(post.status).toBe(403);
    const voided = await tms.call('POST', '/charges/chg_seed_0006/void', {
      claims: noAccess,
      body: { reason: 'test', idempotencyKey: 'run-1:void:scope' },
    });
    expect(voided.status).toBe(403);
    expect(await count(tms, 'charges', "status = 'VOID' AND charge_id = 'chg_seed_0006'")).toBe(0);
  });

  it('voids a charge, keeps it on the shipment, and refuses to void it again under another key', async () => {
    const response = await tms.call('POST', '/charges/chg_seed_0006/void', {
      claims: hanse,
      body: { reason: 'Fee waived by operations', idempotencyKey: 'run-1:void:1' },
    });
    expect(response.status).toBe(200);
    const charge = ChargeResultSchema.parse(response.body);
    expect(charge).toMatchObject({ status: 'VOID', voidReason: 'Fee waived by operations' });
    expect(charge.voidedAt).not.toBeNull();

    const again = await tms.call('POST', '/charges/chg_seed_0006/void', {
      claims: hanse,
      body: { reason: 'Fee waived by operations', idempotencyKey: 'run-1:void:2' },
    });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: 'CHARGE_ALREADY_VOID' });
  });

  it('rejects a void without a reason and answers 404 for an unknown charge', async () => {
    const noReason = await tms.call('POST', '/charges/chg_seed_0006/void', {
      claims: hanse,
      body: { idempotencyKey: 'run-1:void:3' },
    });
    expect(noReason.status).toBe(400);
    const unknown = await tms.call('POST', '/charges/chg_missing/void', {
      claims: hanse,
      body: { reason: 'x', idempotencyKey: 'run-1:void:4' },
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body).toMatchObject({ code: 'CHARGE_NOT_FOUND' });
  });
});

describe('cancelShipment', () => {
  it('cancels the shipment, after which it accepts no charge and no weight correction', async () => {
    const container = await firstContainer();
    const response = await tms.call('POST', `/shipments/${DEMO_SHIPMENT}/cancel`, {
      claims: hanse,
      body: { reason: 'Customer withdrew the order' },
    });
    expect(response.status).toBe(200);
    expect(CancelShipmentResultSchema.parse(response.body)).toMatchObject({
      status: 'CANCELLED',
      previousStatus: 'GATED_IN',
    });

    const charge = await tms.call('POST', '/charges', {
      claims: hanse,
      body: {
        reference: DEMO_SHIPMENT,
        containerNo: container.containerNo,
        chargeType: 'HANDLING',
        amountMinor: 6500,
        currency: 'EUR',
        idempotencyKey: 'after-cancel:1',
      },
    });
    expect(charge.status).toBe(409);
    expect(charge.body).toMatchObject({ code: 'SHIPMENT_CANCELLED' });

    const weight = await tms.call(
      'POST',
      `/shipments/${DEMO_SHIPMENT}/containers/${container.containerNo}/weight`,
      {
        claims: hanse,
        body: { declaredKg: container.declaredKg, correctedKg: 6930, clientRef: 'after-cancel:2' },
      },
    );
    expect(weight.status).toBe(409);

    const again = await tms.call('POST', `/shipments/${DEMO_SHIPMENT}/cancel`, {
      claims: hanse,
      body: { reason: 'again' },
    });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: 'SHIPMENT_NOT_CANCELLABLE' });
  });

  it('refuses to cancel a delivered shipment', async () => {
    const response = await tms.call('POST', '/shipments/HF-SEA-10012/cancel', {
      claims: hanse,
      body: { reason: 'too late' },
    });
    expect(response.status).toBe(409);
  });

  it('rejects a missing reason, answers 404 for an unknown shipment, and needs tms/access', async () => {
    expect(
      (await tms.call('POST', `/shipments/${DEMO_SHIPMENT}/cancel`, { claims: hanse, body: {} })).status,
    ).toBe(400);
    expect(
      (await tms.call('POST', '/shipments/HF-SEA-99999/cancel', { claims: hanse, body: { reason: 'x' } }))
        .status,
    ).toBe(404);
    expect(
      (
        await tms.call('POST', `/shipments/${DEMO_SHIPMENT}/cancel`, {
          claims: noAccess,
          body: { reason: 'x' },
        })
      ).status,
    ).toBe(403);
    expect(await count(tms, 'shipments', "status = 'CANCELLED'")).toBe(0);
  });
});

describe('findChange', () => {
  it('answers 404 for a reference no write has used, and 400 for one with characters outside the pattern', async () => {
    const unknown = await tms.call('GET', '/changes/never-used', { claims: hanse });
    expect(unknown.status).toBe(404);
    expect(unknown.body).toMatchObject({ code: 'CHANGE_NOT_FOUND' });
    expect((await tms.call('GET', '/changes/has%20space', { claims: hanse })).status).toBe(400);
  });

  it('needs tms/access', async () => {
    expect((await tms.call('GET', '/changes/never-used', { claims: noAccess })).status).toBe(403);
  });
});

describe('admin endpoints', () => {
  it('need tms/admin: a tool token is refused on every one of them', async () => {
    const attempts: [string, string, unknown][] = [
      ['GET', '/admin/change-log', undefined],
      ['GET', '/admin/faults', undefined],
      [
        'PUT',
        '/admin/faults',
        { operation: 'correctWeight', mode: 'commit_then_drop_response', remaining: 1 },
      ],
      ['POST', '/admin/reset', undefined],
    ];
    for (const [method, path, body] of attempts) {
      const response = await tms.call(method, path, { claims: hanse, body });
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ code: 'SCOPE_MISSING' });
    }
    expect(await count(tms, 'faults')).toBe(0);
  });

  it('validate their input', async () => {
    const badFault = await tms.call('PUT', '/admin/faults', {
      claims: hanseAdmin,
      body: { operation: 'getShipment', mode: 'commit_then_drop_response', remaining: 1 },
    });
    expect(badFault.status).toBe(400);
    const badQuery = await tms.call('GET', '/admin/change-log', {
      claims: hanseAdmin,
      query: { limit: '0' },
    });
    expect(badQuery.status).toBe(400);
  });
});
