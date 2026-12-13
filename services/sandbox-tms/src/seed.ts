import { z } from 'zod';
import hanseSeed from '../seed/hanse.json' with { type: 'json' };
import northwindSeed from '../seed/northwind.json' with { type: 'json' };
import type { Queryable } from './db.ts';
import { isValidContainerNumber } from './iso6346.ts';
import {
  ChargeIdSchema,
  ChargeStatusSchema,
  ChargeTypeSchema,
  ContainerEventTypeSchema,
  ContainerNoSchema,
  CurrencySchema,
  ShipmentReferenceSchema,
  ShipmentStatusSchema,
} from './schemas.ts';

/**
 * Seed files are checked as strictly as a request body. A wrong container check digit or a charge on a
 * container the shipment does not have is reported here, by name, instead of as a constraint error halfway
 * through a reset.
 */
const SeedContainerSchema = z.strictObject({
  containerNo: ContainerNoSchema.refine(isValidContainerNumber, 'is not a valid ISO 6346 container number'),
  isoType: z.string().min(1),
  declaredKg: z.int().min(1),
  correctedKg: z.int().min(1).nullable(),
  sealNo: z.string().min(1),
  events: z.array(
    z.strictObject({
      type: ContainerEventTypeSchema,
      occurredAt: z.iso.datetime(),
      location: z.string().min(1),
      measuredKg: z.int().min(1).nullable(),
      note: z.string().min(1).nullable(),
    }),
  ),
});

const SeedChargeSchema = z.strictObject({
  chargeId: ChargeIdSchema,
  containerNo: ContainerNoSchema,
  chargeType: ChargeTypeSchema,
  amountMinor: z.int().min(1),
  currency: CurrencySchema,
  status: ChargeStatusSchema,
  postedAt: z.iso.datetime(),
  voidedAt: z.iso.datetime().nullable(),
  voidReason: z.string().min(1).nullable(),
});

const SeedShipmentSchema = z.strictObject({
  reference: ShipmentReferenceSchema,
  status: ShipmentStatusSchema.exclude(['CANCELLED']),
  consigneeCode: z.string().min(1),
  carrierScac: z.string().length(4),
  originPort: z.string().min(1),
  destinationPort: z.string().min(1),
  vessel: z.string().min(1),
  voyage: z.string().min(1),
  eta: z.iso.date(),
  goodsDescription: z.string().min(1),
  containers: z.array(SeedContainerSchema).min(1),
  charges: z.array(SeedChargeSchema),
});

export const SeedSchema = z
  .strictObject({
    dataset: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
    company: z.string().min(1),
    consignees: z.array(
      z.strictObject({
        code: z.string().min(1),
        name: z.string().min(1),
        city: z.string().min(1),
        country: z.string().length(2),
        contactEmail: z.email(),
        paymentTerms: z.string().min(1),
        creditLimitMinor: z.int().min(0),
        currency: CurrencySchema,
      }),
    ),
    carriers: z.array(z.strictObject({ scac: z.string().length(4), name: z.string().min(1) })),
    shipments: z.array(SeedShipmentSchema),
  })
  .superRefine((seed, context) => {
    const consignees = new Set(seed.consignees.map((consignee) => consignee.code));
    const carriers = new Set(seed.carriers.map((carrier) => carrier.scac));
    const references = new Set<string>();
    const chargeIds = new Set<string>();
    const fail = (message: string): void => {
      context.addIssue({ code: 'custom', message });
    };
    for (const shipment of seed.shipments) {
      if (references.has(shipment.reference)) fail(`shipment ${shipment.reference} appears twice`);
      references.add(shipment.reference);
      if (!consignees.has(shipment.consigneeCode)) {
        fail(`shipment ${shipment.reference} names unknown consignee ${shipment.consigneeCode}`);
      }
      if (!carriers.has(shipment.carrierScac)) {
        fail(`shipment ${shipment.reference} names unknown carrier ${shipment.carrierScac}`);
      }
      const containers = new Set(shipment.containers.map((container) => container.containerNo));
      if (containers.size !== shipment.containers.length) {
        fail(`shipment ${shipment.reference} lists a container twice`);
      }
      for (const charge of shipment.charges) {
        if (!containers.has(charge.containerNo)) {
          fail(
            `charge ${charge.chargeId} names a container that shipment ${shipment.reference} does not have`,
          );
        }
        if (chargeIds.has(charge.chargeId)) fail(`charge ${charge.chargeId} appears twice`);
        chargeIds.add(charge.chargeId);
        if ((charge.status === 'VOID') !== (charge.voidedAt !== null)) {
          fail(`charge ${charge.chargeId} must have voidedAt exactly when it is VOID`);
        }
      }
    }
  });

export type Seed = z.infer<typeof SeedSchema>;

/** The datasets this deployment can restore. The JSON is bundled, so a reset needs nothing but the database. */
const BUNDLED: Readonly<Record<string, unknown>> = { hanse: hanseSeed, northwind: northwindSeed };

export const bundledDatasets = (): string[] => Object.keys(BUNDLED);

export function bundledSeed(dataset: string): Seed | undefined {
  if (!Object.hasOwn(BUNDLED, dataset)) return undefined;
  const seed = SeedSchema.parse(BUNDLED[dataset]);
  // The file may only fill the dataset it is registered under, whatever it says inside.
  if (seed.dataset !== dataset) {
    throw new Error(`Seed registered as ${dataset} declares dataset ${seed.dataset}`);
  }
  return seed;
}

export interface SeedCounts {
  readonly shipments: number;
  readonly containers: number;
  readonly events: number;
  readonly charges: number;
}

/**
 * Writes one table's seed rows in a single statement: inserted, or, when the row is still there, overwritten
 * with the seed's values. The rows travel as one JSON parameter and are unpacked by the database, which keeps
 * a reset to a dozen Data API calls instead of one per row.
 */
async function upsertRows(
  tx: Queryable,
  dataset: string,
  table: string,
  key: readonly string[],
  columns: readonly (readonly [name: string, type: string])[],
  rows: readonly Readonly<Record<string, string | number | null>>[],
): Promise<void> {
  if (rows.length === 0) return;
  // Table and column names are constants from the callers below; values travel only inside the parameter.
  const names = columns.map(([name]) => name);
  const updates = names.filter((name) => !key.includes(name)).map((name) => `${name} = EXCLUDED.${name}`);
  await tx.query(
    `INSERT INTO ${table} (dataset, ${names.join(', ')})
     SELECT CAST(:dataset AS text), ${names.map((name) => `r.${name}`).join(', ')}
       FROM jsonb_to_recordset(CAST(:rows AS jsonb))
         AS r(${columns.map(([name, type]) => `${name} ${type}`).join(', ')})
     ON CONFLICT (dataset, ${key.join(', ')}) DO UPDATE SET ${updates.join(', ')}`,
    { dataset, rows: JSON.stringify(rows) },
  );
}

/**
 * How each business table is cleared before the seed is written, children before parents so that deletes
 * respect foreign keys. `charges` is not in the list: a system of record does not delete a posted charge, so
 * the reset voids the charges callers posted (see admin-reset.ts) and keeps them. A row such a charge depends
 * on (its container, the container's shipment, the shipment's parties) therefore stays, and the seed then
 * overwrites it; every other row is deleted and written again. A kept row the seed no longer has stays as it is.
 */
const CLEAR_ORDER: readonly (readonly [table: string, keptIf: string | null])[] = [
  ['container_events', null],
  ['exceptions', null],
  [
    'containers',
    `EXISTS (SELECT 1 FROM charges k
              WHERE k.dataset = t.dataset AND k.reference = t.reference AND k.container_no = t.container_no)`,
  ],
  [
    'shipments',
    'EXISTS (SELECT 1 FROM containers k WHERE k.dataset = t.dataset AND k.reference = t.reference)',
  ],
  [
    'consignees',
    'EXISTS (SELECT 1 FROM shipments k WHERE k.dataset = t.dataset AND k.consignee_code = t.code)',
  ],
  ['carriers', 'EXISTS (SELECT 1 FROM shipments k WHERE k.dataset = t.dataset AND k.carrier_scac = t.scac)'],
];

/**
 * Restores the business data of one dataset to the seed. Must run in a transaction. Charges callers posted are
 * kept as they are (the caller voids them first); the seed's own charges are restored to the seed. The change
 * log is not touched: it is append-only, and a reset is one more entry in it (written by the caller).
 */
export async function loadSeed(tx: Queryable, seed: Seed): Promise<SeedCounts> {
  const dataset = seed.dataset;
  for (const [table, keptIf] of CLEAR_ORDER) {
    await tx.query(
      `DELETE FROM ${table} t WHERE t.dataset = :dataset${keptIf === null ? '' : ` AND NOT ${keptIf}`}`,
      { dataset },
    );
  }

  await upsertRows(
    tx,
    dataset,
    'consignees',
    ['code'],
    [
      ['code', 'text'],
      ['name', 'text'],
      ['city', 'text'],
      ['country', 'text'],
      ['contact_email', 'text'],
      ['payment_terms', 'text'],
      ['credit_limit_minor', 'integer'],
      ['currency', 'text'],
    ],
    seed.consignees.map((consignee) => ({
      code: consignee.code,
      name: consignee.name,
      city: consignee.city,
      country: consignee.country,
      contact_email: consignee.contactEmail,
      payment_terms: consignee.paymentTerms,
      credit_limit_minor: consignee.creditLimitMinor,
      currency: consignee.currency,
    })),
  );

  await upsertRows(
    tx,
    dataset,
    'carriers',
    ['scac'],
    [
      ['scac', 'text'],
      ['name', 'text'],
    ],
    seed.carriers,
  );

  await upsertRows(
    tx,
    dataset,
    'shipments',
    ['reference'],
    [
      ['reference', 'text'],
      ['status', 'text'],
      ['consignee_code', 'text'],
      ['carrier_scac', 'text'],
      ['origin_port', 'text'],
      ['destination_port', 'text'],
      ['vessel', 'text'],
      ['voyage', 'text'],
      ['eta', 'date'],
      ['goods_description', 'text'],
      // No seeded shipment is cancelled; written so that a kept shipment loses a cancellation as well.
      ['cancel_reason', 'text'],
      ['cancelled_at', 'timestamptz'],
    ],
    seed.shipments.map((shipment) => ({
      reference: shipment.reference,
      status: shipment.status,
      consignee_code: shipment.consigneeCode,
      carrier_scac: shipment.carrierScac,
      origin_port: shipment.originPort,
      destination_port: shipment.destinationPort,
      vessel: shipment.vessel,
      voyage: shipment.voyage,
      eta: shipment.eta,
      goods_description: shipment.goodsDescription,
      cancel_reason: null,
      cancelled_at: null,
    })),
  );

  const containers = seed.shipments.flatMap((shipment) =>
    shipment.containers.map((container) => ({ shipment, container })),
  );
  await upsertRows(
    tx,
    dataset,
    'containers',
    ['reference', 'container_no'],
    [
      ['reference', 'text'],
      ['container_no', 'text'],
      ['iso_type', 'text'],
      ['declared_kg', 'integer'],
      ['corrected_kg', 'integer'],
      ['seal_no', 'text'],
    ],
    containers.map(({ shipment, container }) => ({
      reference: shipment.reference,
      container_no: container.containerNo,
      iso_type: container.isoType,
      declared_kg: container.declaredKg,
      corrected_kg: container.correctedKg,
      seal_no: container.sealNo,
    })),
  );

  const events = containers.flatMap(({ shipment, container }) =>
    container.events.map((event, index) => ({
      // Stable across resets, so an event cited as evidence in one rehearsal is the same event in the next.
      event_id: `${shipment.reference}-${container.containerNo}-${String(index + 1).padStart(2, '0')}`,
      reference: shipment.reference,
      container_no: container.containerNo,
      event_type: event.type,
      occurred_at: event.occurredAt,
      location: event.location,
      measured_kg: event.measuredKg,
      note: event.note,
    })),
  );
  await upsertRows(
    tx,
    dataset,
    'container_events',
    ['event_id'],
    [
      ['event_id', 'text'],
      ['reference', 'text'],
      ['container_no', 'text'],
      ['event_type', 'text'],
      ['occurred_at', 'timestamptz'],
      ['location', 'text'],
      ['measured_kg', 'integer'],
      ['note', 'text'],
    ],
    events,
  );

  const charges = seed.shipments.flatMap((shipment) =>
    shipment.charges.map((charge) => ({
      charge_id: charge.chargeId,
      reference: shipment.reference,
      container_no: charge.containerNo,
      charge_type: charge.chargeType,
      amount_minor: charge.amountMinor,
      currency: charge.currency,
      status: charge.status,
      posted_at: charge.postedAt,
      voided_at: charge.voidedAt,
      void_reason: charge.voidReason,
    })),
  );
  // The seed's own charges have fixed ids and are restored to the seed, a void from a rehearsal included.
  await upsertRows(
    tx,
    dataset,
    'charges',
    ['charge_id'],
    [
      ['charge_id', 'text'],
      ['reference', 'text'],
      ['container_no', 'text'],
      ['charge_type', 'text'],
      ['amount_minor', 'integer'],
      ['currency', 'text'],
      ['status', 'text'],
      ['posted_at', 'timestamptz'],
      ['voided_at', 'timestamptz'],
      ['void_reason', 'text'],
    ],
    charges,
  );

  return {
    shipments: seed.shipments.length,
    containers: containers.length,
    events: events.length,
    charges: charges.length,
  };
}
