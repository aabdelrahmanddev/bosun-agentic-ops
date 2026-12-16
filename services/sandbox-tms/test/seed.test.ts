import { describe, expect, it } from 'vitest';
import hanseJson from '../seed/hanse.json' with { type: 'json' };
import northwindJson from '../seed/northwind.json' with { type: 'json' };
import { iso6346CheckDigit, isValidContainerNumber } from '../src/iso6346.ts';
import type { Seed } from '../src/seed.ts';
import { bundledDatasets, bundledSeed, SeedSchema } from '../src/seed.ts';

const hanse = SeedSchema.parse(hanseJson);
const northwind = SeedSchema.parse(northwindJson);

const containersOf = (seed: Seed) =>
  seed.shipments.flatMap((shipment) =>
    shipment.containers.map((container) => ({ reference: shipment.reference, ...container })),
  );

describe('ISO 6346 check digit', () => {
  it('computes the check digit of the widely published worked example', () => {
    // CSQU3054383: the weighted sum of the first ten characters is 6185, and 6185 mod 11 is 3.
    expect(iso6346CheckDigit('CSQU305438')).toBe(3);
    expect(isValidContainerNumber('CSQU3054383')).toBe(true);
  });

  it('maps a remainder of 10 to the check digit 0', () => {
    // AAAU000006: (10 + 20 + 40) + 32 * 8 + 6 * 512 = 3398, and 3398 mod 11 is 10.
    expect(iso6346CheckDigit('AAAU000006')).toBe(0);
  });

  it('rejects a wrong check digit, a transposition and a malformed number', () => {
    for (const number of ['CSQU3054384', 'CSQU3504383', 'CSQ3054383', 'csqu3054383', 'CSQX3054383', '']) {
      expect(isValidContainerNumber(number), number).toBe(false);
    }
  });
});

describe('seed data', () => {
  it.each([
    ['hanse', hanse],
    ['northwind', northwind],
  ])('%s: every container number is a valid ISO 6346 number, and none is used twice', (_name, seed) => {
    const numbers = containersOf(seed).map((container) => container.containerNo);
    expect(numbers.length).toBeGreaterThan(0);
    expect(numbers.filter((number) => !isValidContainerNumber(number))).toEqual([]);
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  it('refuses a seed whose container number has a wrong check digit', () => {
    const broken = structuredClone(hanseJson);
    const container = broken.shipments[0]?.containers[0];
    if (container === undefined) throw new Error('the seed has no container');
    const digit = Number(container.containerNo.slice(-1));
    container.containerNo = `${container.containerNo.slice(0, 10)}${(digit + 1) % 10}`;
    expect(SeedSchema.safeParse(broken).success).toBe(false);
  });

  it('Hanse Freight has about a dozen shipments of one to four containers, with charges and weighbridge readings', () => {
    expect(hanse.dataset).toBe('hanse');
    expect(hanse.shipments).toHaveLength(12);
    const sizes = hanse.shipments.map((shipment) => shipment.containers.length);
    expect(Math.min(...sizes)).toBe(1);
    expect(Math.max(...sizes)).toBe(4);

    const charges = hanse.shipments.flatMap((shipment) => shipment.charges);
    expect(charges.length).toBeGreaterThanOrEqual(3);
    expect(new Set(charges.map((charge) => charge.chargeType))).toEqual(
      new Set(['REWEIGH_FEE', 'DEMURRAGE', 'HANDLING']),
    );
    expect(charges.every((charge) => Number.isInteger(charge.amountMinor))).toBe(true);

    const weighed = containersOf(hanse).filter((container) =>
      container.events.some((event) => event.type === 'WEIGHBRIDGE' && event.measuredKg !== null),
    );
    expect(weighed.length).toBeGreaterThanOrEqual(20);
  });

  it('HF-SEA-10023 is the demo case: Baltic Timber, 18,200 kg declared, 19,700 kg weighed, each container 5 to 10 % over', () => {
    const shipment = hanse.shipments.find((candidate) => candidate.reference === 'HF-SEA-10023');
    if (shipment === undefined) throw new Error('HF-SEA-10023 is missing from the seed');
    const consignee = hanse.consignees.find((candidate) => candidate.code === shipment.consigneeCode);
    expect(consignee?.name).toBe('Baltic Timber');
    expect(shipment.containers).toHaveLength(3);
    expect(shipment.charges).toEqual([]);

    const readings = shipment.containers.map((container) => {
      const weighbridge = container.events.filter((event) => event.type === 'WEIGHBRIDGE');
      expect(weighbridge).toHaveLength(1);
      expect(container.correctedKg).toBeNull();
      return { declared: container.declaredKg, measured: weighbridge[0]?.measuredKg ?? 0 };
    });
    expect(readings.reduce((sum, reading) => sum + reading.declared, 0)).toBe(18_200);
    expect(readings.reduce((sum, reading) => sum + reading.measured, 0)).toBe(19_700);
    for (const { declared, measured } of readings) {
      const excess = (measured - declared) / declared;
      expect(excess).toBeGreaterThan(0.05);
      expect(excess).toBeLessThan(0.1);
    }
  });

  it('Northwind is a separate dataset that shares no shipment, container, consignee or carrier with Hanse', () => {
    expect(northwind.dataset).toBe('northwind');
    expect(northwind.shipments.length).toBeGreaterThanOrEqual(3);
    const shared = <T>(a: T[], b: T[]) => a.filter((value) => b.includes(value));
    expect(
      shared(
        hanse.shipments.map((s) => s.reference),
        northwind.shipments.map((s) => s.reference),
      ),
    ).toEqual([]);
    expect(
      shared(
        containersOf(hanse).map((c) => c.containerNo),
        containersOf(northwind).map((c) => c.containerNo),
      ),
    ).toEqual([]);
    expect(
      shared(
        hanse.consignees.map((c) => c.code),
        northwind.consignees.map((c) => c.code),
      ),
    ).toEqual([]);
    expect(
      shared(
        hanse.carriers.map((c) => c.scac),
        northwind.carriers.map((c) => c.scac),
      ),
    ).toEqual([]);
  });

  it('uses only addresses that reach no person: reserved example domains, or the SES success simulator', () => {
    // The demo consignee's coordinator is the Amazon SES mailbox simulator, which a sandboxed SES account may send
    // to without verifying it (SES developer guide, read 2026-12-13), so the demo's e-mail step really sends.
    const simulator = 'success@simulator.amazonses.com';
    for (const consignee of [...hanse.consignees, ...northwind.consignees]) {
      if (consignee.contactEmail !== simulator) expect(consignee.contactEmail).toMatch(/\.example$/);
    }
    expect(hanse.consignees.find((consignee) => consignee.code === 'BALTIM')?.contactEmail).toBe(simulator);
  });

  it('bundles exactly these two datasets for reset', () => {
    expect(bundledDatasets().sort()).toEqual(['hanse', 'northwind']);
    expect(bundledSeed('hanse')?.shipments).toHaveLength(12);
    expect(bundledSeed('acme')).toBeUndefined();
    // A name inherited from Object.prototype is not a dataset.
    expect(bundledSeed('constructor')).toBeUndefined();
  });
});
