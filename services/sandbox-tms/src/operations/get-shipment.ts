import { z } from 'zod';
import type { Db } from '../db.ts';
import { queryRows } from '../db.ts';
import { notFound } from '../errors.ts';
import type { Shipment } from '../schemas.ts';
import { ShipmentSchema } from '../schemas.ts';
import { CHARGE_COLUMNS, ChargeRowSchema, toCharge } from './charges.ts';
import type { CallContext, OperationResult } from './support.ts';

const ShipmentRowSchema = z.object({
  reference: z.string(),
  status: z.string(),
  origin_port: z.string(),
  destination_port: z.string(),
  vessel: z.string(),
  voyage: z.string(),
  eta: z.string(),
  goods_description: z.string(),
  consignee_code: z.string(),
  consignee_name: z.string(),
  consignee_city: z.string(),
  consignee_country: z.string(),
  consignee_contact_email: z.string(),
  carrier_scac: z.string(),
  carrier_name: z.string(),
});

const ContainerRowSchema = z.object({
  container_no: z.string(),
  iso_type: z.string(),
  declared_kg: z.number(),
  corrected_kg: z.number().nullable(),
  vgm_kg: z.number().nullable(),
  seal_no: z.string(),
});

/**
 * The booking as the system of record holds it: parties with the consignee's contact address, containers with
 * their declared, corrected and verified (weighbridge) weights, and charges.
 */
export async function getShipment(
  db: Db,
  ctx: CallContext,
  input: { readonly reference: string },
): Promise<OperationResult<Shipment>> {
  const scope = { dataset: ctx.dataset, reference: input.reference };
  // Three independent reads. They are not in one transaction: a booking read is a snapshot for a person or
  // an agent to look at, and a write that follows states what it expects (see correctWeight).
  const [shipments, containers, charges] = await Promise.all([
    queryRows(
      db,
      ShipmentRowSchema,
      `SELECT s.reference, s.status, s.origin_port, s.destination_port, s.vessel, s.voyage,
              CAST(s.eta AS text) AS eta, s.goods_description,
              c.code AS consignee_code, c.name AS consignee_name, c.city AS consignee_city,
              c.country AS consignee_country, c.contact_email AS consignee_contact_email, k.scac AS carrier_scac, k.name AS carrier_name
         FROM shipments s
         JOIN consignees c ON c.dataset = s.dataset AND c.code = s.consignee_code
         JOIN carriers k ON k.dataset = s.dataset AND k.scac = s.carrier_scac
        WHERE s.dataset = :dataset AND s.reference = :reference`,
      scope,
    ),
    queryRows(
      db,
      ContainerRowSchema,
      // The verified gross mass is the latest weighbridge reading; ties on the time fall to the event id so
      // that the answer is the same on every read.
      `SELECT c.container_no, c.iso_type, c.declared_kg, c.corrected_kg, c.seal_no,
              (SELECT e.measured_kg
                 FROM container_events e
                WHERE e.dataset = c.dataset AND e.reference = c.reference
                  AND e.container_no = c.container_no AND e.event_type = 'WEIGHBRIDGE'
                ORDER BY e.occurred_at DESC, e.event_id DESC
                LIMIT 1) AS vgm_kg
         FROM containers c
        WHERE c.dataset = :dataset AND c.reference = :reference
        ORDER BY c.container_no`,
      scope,
    ),
    queryRows(
      db,
      ChargeRowSchema,
      `SELECT ${CHARGE_COLUMNS}
         FROM charges
        WHERE dataset = :dataset AND reference = :reference
        ORDER BY posted_at, charge_id`,
      scope,
    ),
  ]);

  const shipment = shipments[0];
  if (shipment === undefined) {
    throw notFound('SHIPMENT_NOT_FOUND', `Shipment ${input.reference} does not exist.`);
  }

  return {
    status: 200,
    body: ShipmentSchema.parse({
      reference: shipment.reference,
      status: shipment.status,
      originPort: shipment.origin_port,
      destinationPort: shipment.destination_port,
      vessel: shipment.vessel,
      voyage: shipment.voyage,
      eta: shipment.eta,
      goodsDescription: shipment.goods_description,
      consignee: {
        code: shipment.consignee_code,
        name: shipment.consignee_name,
        city: shipment.consignee_city,
        country: shipment.consignee_country,
        contactEmail: shipment.consignee_contact_email,
      },
      carrier: { scac: shipment.carrier_scac, name: shipment.carrier_name },
      containers: containers.map((container) => ({
        containerNo: container.container_no,
        isoType: container.iso_type,
        declaredKg: container.declared_kg,
        correctedKg: container.corrected_kg,
        vgmKg: container.vgm_kg,
        sealNo: container.seal_no,
      })),
      charges: charges.map(toCharge),
    }),
  };
}
