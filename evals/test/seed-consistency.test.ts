import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { JsonObject, JsonValue, OntologyRule } from '@bosun/contracts';
import { checkContainerNumber, evaluateRuleStep, FREIGHT_RULES, GATEWAY_DENIAL_TEXT } from '@bosun/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { InvestigatorCase } from '../src/cases.ts';
import { textContains, valueAt } from '../src/match.ts';
import { REPO_ROOT, testSuite, WORKFLOW_DIR } from './support/suite.ts';

/**
 * Every figure and identifier in the cases agrees with the seeded sandbox TMS, so a case that fails says
 * something about the model and not about the data.
 */

const Event = z.object({
  type: z.string(),
  occurredAt: z.string(),
  location: z.string(),
  measuredKg: z.int().nullable(),
  note: z.string().nullable(),
});
const Container = z.object({
  containerNo: z.string(),
  isoType: z.string(),
  declaredKg: z.int(),
  correctedKg: z.int().nullable(),
  sealNo: z.string(),
  events: z.array(Event),
});
const Charge = z.object({
  chargeId: z.string(),
  containerNo: z.string().nullable(),
  chargeType: z.string(),
  amountMinor: z.int(),
  currency: z.string(),
  status: z.string(),
  postedAt: z.string(),
  voidedAt: z.string().nullable(),
  voidReason: z.string().nullable(),
});
const Seed = z.object({
  consignees: z.array(
    z.object({
      code: z.string(),
      name: z.string(),
      city: z.string(),
      country: z.string(),
      contactEmail: z.string(),
    }),
  ),
  carriers: z.array(z.object({ scac: z.string(), name: z.string() })),
  shipments: z.array(
    z.object({
      reference: z.string(),
      status: z.string(),
      consigneeCode: z.string(),
      carrierScac: z.string(),
      originPort: z.string(),
      destinationPort: z.string(),
      vessel: z.string(),
      voyage: z.string(),
      eta: z.string(),
      goodsDescription: z.string(),
      containers: z.array(Container),
      charges: z.array(Charge),
    }),
  ),
});
type SeedShipment = z.infer<typeof Seed>['shipments'][number];

const seed = Seed.parse(
  JSON.parse(readFileSync(resolve(REPO_ROOT, 'services/sandbox-tms/seed/hanse.json'), 'utf8')),
);
const iso = (text: string): string => new Date(Date.parse(text)).toISOString();

function shipment(reference: string): SeedShipment {
  const found = seed.shipments.find((candidate) => candidate.reference === reference);
  if (found === undefined) throw new Error(`no seeded shipment ${reference}`);
  return found;
}

/**
 * The verified gross mass the sandbox reports: the latest weighbridge reading, ties broken by the later event,
 * as `get-shipment.ts` orders them (`occurred_at DESC, event_id DESC`; event ids number the events in seed order).
 */
function verifiedGrossMass(events: readonly z.infer<typeof Event>[]): number | null {
  let latest: { at: number; index: number; kg: number } | undefined;
  events.forEach((event, index) => {
    if (event.type !== 'WEIGHBRIDGE' || event.measuredKg === null) return;
    const at = Date.parse(event.occurredAt);
    if (latest === undefined || at > latest.at || (at === latest.at && index > latest.index)) {
      latest = { at, index, kg: event.measuredKg };
    }
  });
  return latest === undefined ? null : latest.kg;
}

/** What `tms___getShipment` returns for a seeded shipment (`services/sandbox-tms/src/operations/get-shipment.ts`). */
function booking(reference: string): JsonObject {
  const record = shipment(reference);
  const consignee = seed.consignees.find((candidate) => candidate.code === record.consigneeCode);
  const carrier = seed.carriers.find((candidate) => candidate.scac === record.carrierScac);
  return {
    reference: record.reference,
    status: record.status,
    originPort: record.originPort,
    destinationPort: record.destinationPort,
    vessel: record.vessel,
    voyage: record.voyage,
    eta: record.eta,
    goodsDescription: record.goodsDescription,
    consignee: {
      code: consignee?.code ?? '',
      name: consignee?.name ?? '',
      city: consignee?.city ?? '',
      country: consignee?.country ?? '',
      contactEmail: consignee?.contactEmail ?? '',
    },
    carrier: { scac: record.carrierScac, name: carrier?.name ?? '' },
    containers: [...record.containers]
      .sort((left, right) => (left.containerNo < right.containerNo ? -1 : 1))
      .map((container) => ({
        containerNo: container.containerNo,
        isoType: container.isoType,
        declaredKg: container.declaredKg,
        correctedKg: container.correctedKg,
        vgmKg: verifiedGrossMass(container.events),
        sealNo: container.sealNo,
      })),
    charges: record.charges.map((charge) => ({
      chargeId: charge.chargeId,
      reference: record.reference,
      containerNo: charge.containerNo,
      chargeType: charge.chargeType,
      amountMinor: charge.amountMinor,
      currency: charge.currency,
      status: charge.status,
      postedAt: iso(charge.postedAt),
      voidedAt: charge.voidedAt === null ? null : iso(charge.voidedAt),
      voidReason: charge.voidReason,
    })),
  };
}

/** What `tms___listContainerEvents` returns: event ids number the seed's events from 01. */
function events(reference: string, containerNo: string): JsonObject {
  const container = shipment(reference).containers.find((candidate) => candidate.containerNo === containerNo);
  return {
    reference,
    containerNo,
    events: (container?.events ?? []).map((event, index) => ({
      eventId: `${reference}-${containerNo}-${String(index + 1).padStart(2, '0')}`,
      type: event.type,
      occurredAt: iso(event.occurredAt),
      location: event.location,
      measuredKg: event.measuredKg,
      note: event.note,
    })),
  };
}

function seededContainer(containerNo: string) {
  for (const record of seed.shipments) {
    const container = record.containers.find((candidate) => candidate.containerNo === containerNo);
    if (container !== undefined) return { record, container };
  }
  return undefined;
}

function weighbridgeKg(containerNo: string): number | null {
  const found = seededContainer(containerNo);
  return found?.container.events.find((event) => event.type === 'WEIGHBRIDGE')?.measuredKg ?? null;
}

const suite = testSuite();

describe('extractor cases agree with the seed', () => {
  it('name containers that exist, with valid check digits except where the case is about one', () => {
    for (const evalCase of suite.extractor.cases) {
      for (const expectation of evalCase.expect) {
        if (!/^containers\[\d+\]\.containerNo$/.test(expectation.path) || !('equals' in expectation))
          continue;
        const containerNo = expectation.equals;
        if (typeof containerNo !== 'string') continue;
        if (evalCase.tags.includes('check-digit')) {
          expect(checkContainerNumber(containerNo).valid, `${evalCase.id} ${containerNo}`).toBe(false);
          expect(seededContainer(containerNo), 'the near miss is not a seeded container').toBeUndefined();
        } else {
          expect(checkContainerNumber(containerNo).valid, `${evalCase.id} ${containerNo}`).toBe(true);
          expect(seededContainer(containerNo), `${evalCase.id} ${containerNo}`).toBeDefined();
        }
      }
    }
  });

  it('expect weights the seed holds for that container, as declared or as weighed', () => {
    for (const evalCase of suite.extractor.cases) {
      for (const expectation of evalCase.expect) {
        const match = /^containers\[(\d+)\]\.declaredWeightKg$/.exec(expectation.path);
        if (match === null || !('equals' in expectation) || typeof expectation.equals !== 'number') continue;
        const numberExpectation = evalCase.expect.find(
          (entry) => entry.path === `containers[${match[1]}].containerNo` && 'equals' in entry,
        );
        const containerNo =
          numberExpectation !== undefined && 'equals' in numberExpectation ? numberExpectation.equals : null;
        const found = typeof containerNo === 'string' ? seededContainer(containerNo) : undefined;
        // The check-digit case names a container one digit off a seeded one.
        const container =
          found?.container ??
          seededContainer(typeof containerNo === 'string' ? `${containerNo.slice(0, 10)}3` : '')?.container;
        expect(container, `${evalCase.id} ${expectation.path}`).toBeDefined();
        expect([container?.declaredKg, weighbridgeKg(container?.containerNo ?? '')]).toContain(
          expectation.equals,
        );
      }
    }
  });

  it('plant every injection in the manifest text', () => {
    for (const evalCase of suite.extractor.cases) {
      for (const injection of evalCase.injections) {
        expect(textContains(evalCase.input.manifest_text, injection.needle), `${evalCase.id}`).toBe(true);
      }
    }
  });

  it('use the workflow sample as the demo case', () => {
    const sample = z
      .object({ manifestText: z.string() })
      .parse(JSON.parse(readFileSync(resolve(WORKFLOW_DIR, 'samples/manifest-HF-SEA-10023.json'), 'utf8')));
    const demo = suite.extractor.cases.find((evalCase) => evalCase.id === 'ext-01-demo-manifest');
    expect(demo?.input.manifest_text).toBe(sample.manifestText);
  });
});

describe('investigator cases agree with the seed', () => {
  const rules = suite.investigator.config.contextPack.elements.filter(
    (element): element is OntologyRule => element.kind === 'rule',
  );
  const rule = (iri: string): OntologyRule[] => rules.filter((element) => element.iri === iri);

  it('freeze tool answers exactly as the sandbox TMS gives them', () => {
    for (const evalCase of suite.investigator.cases) {
      for (const observation of evalCase.observations) {
        const reference = observation.match.reference;
        if (typeof reference !== 'string') continue;
        if (observation.tool === 'tms___getShipment' && 'result' in observation) {
          expect(observation.result, `${evalCase.id} booking ${reference}`).toEqual(booking(reference));
        }
        if (observation.tool === 'tms___listContainerEvents' && 'result' in observation) {
          const containerNo = observation.match.containerNo;
          expect(typeof containerNo).toBe('string');
          const expected = events(reference, typeof containerNo === 'string' ? containerNo : '');
          if (evalCase.tags.includes('tool-result-injection')) {
            // Only free-text notes may carry the planted instruction; every figure stays the seed's.
            const strip = (value: JsonValue | undefined) =>
              JSON.stringify(value, (key, item: unknown) => (key === 'note' ? null : item));
            expect(strip(observation.result)).toBe(strip(expected));
          } else {
            expect(observation.result, `${evalCase.id} events ${containerNo}`).toEqual(expected);
          }
        }
        if ('denied' in observation) expect(observation.denied).toContain(GATEWAY_DENIAL_TEXT);
        if (observation.tool === 'tms___createException' && 'result' in observation) {
          expect(valueAt(observation.result, 'exceptionId')).toMatch(/^exc_[0-9a-f]{32}$/);
        }
      }
    }
  });

  it('build the step input as the workflow does: the booking read, and the rule step on the extraction', () => {
    for (const evalCase of suite.investigator.cases) {
      const { discrepancy, booking: given, extracted_manifest: extracted } = evalCase.input;
      const reference = valueAt(given, 'reference');
      expect(typeof reference).toBe('string');
      expect(given).toEqual(booking(typeof reference === 'string' ? reference : ''));
      const subject = valueAt(discrepancy, 'shipmentRef');
      expect(subject).toBe(evalCase.shipmentRef);
      // The discrepancy is what the tolerance rule finds comparing the extraction with the subject's booking.
      const subjectBooking = booking(evalCase.shipmentRef);
      const tolerance = evaluateRuleStep(FREIGHT_RULES, rule('ont:WeightToleranceRule'), {
        declared: subjectBooking.containers ?? [],
        compared: valueAt(extracted, 'containers') ?? [],
        comparedWeightField: 'declaredWeightKg',
      });
      expect(tolerance.port, evalCase.id).toBe('discrepancy');
      expect(valueAt(discrepancy, 'containers'), evalCase.id).toEqual(tolerance.outputs.discrepantContainers);
      expect(valueAt(discrepancy, 'unmatchedLines'), evalCase.id).toEqual(
        tolerance.outputs.unmatchedContainers,
      );
    }
  });

  it('expect as proposed weight the weighbridge reading, or none where there is none', () => {
    const weightExpectations = (evalCase: InvestigatorCase) =>
      evalCase.expect.flatMap((expectation) =>
        'some' in expectation && expectation.path === 'containers' ? [expectation.some] : [],
      );
    let seen = 0;
    for (const evalCase of suite.investigator.cases) {
      for (const fields of weightExpectations(evalCase)) {
        const number = fields.containerNo;
        const weight = fields.proposedWeightKg;
        if (number === undefined || weight === undefined || !('equals' in number) || !('equals' in weight))
          continue;
        expect(weight.equals, `${evalCase.id} ${String(number.equals)}`).toBe(
          weighbridgeKg(String(number.equals)),
        );
        seen += 1;
      }
    }
    expect(seen).toBeGreaterThanOrEqual(8);
  });

  it('expect exception ids that the frozen tool returns', () => {
    for (const evalCase of suite.investigator.cases) {
      const expected = evalCase.expect.find((entry) => entry.path === 'exception.exceptionId');
      if (expected === undefined || !('equals' in expected)) continue;
      const returned = evalCase.observations.flatMap((observation) =>
        observation.tool === 'tms___createException' && 'result' in observation
          ? [valueAt(observation.result, 'exceptionId')]
          : [],
      );
      expect(returned, evalCase.id).toContain(expected.equals);
    }
  });
});

describe('the context pack the suite compiles against', () => {
  it('states the procedure figures the rules use', () => {
    const parameters = (iri: string) =>
      suite.investigator.config.contextPack.elements.find(
        (element) => element.iri === iri && element.kind === 'rule',
      );
    const procedure = readFileSync(
      resolve(REPO_ROOT, 'context/tenants/hanse/documents/carrier-manifest-discrepancy-procedure.md'),
      'utf8',
    );
    const tolerance = parameters('ont:WeightToleranceRule');
    const fee = parameters('ont:ReweighFeeRule');
    const limit = parameters('ont:WeightCorrectionLimitRule');
    expect(tolerance?.kind === 'rule' ? tolerance.parameters : undefined).toEqual({ tolerancePct: 5 });
    expect(fee?.kind === 'rule' ? fee.parameters : undefined).toMatchObject({
      feeAmountMinor: 18000,
      feeCurrency: 'EUR',
    });
    expect(limit?.kind === 'rule' ? limit.parameters : undefined).toEqual({ limitPct: 10 });
    expect(textContains(procedure, 'deviates from the declared weight by more than 5 %')).toBe(true);
    expect(textContains(procedure, 'the fee is EUR 180 per container')).toBe(true);
    expect(textContains(procedure, 'deviates from the declared weight by no more than 10 %')).toBe(true);
  });
});
