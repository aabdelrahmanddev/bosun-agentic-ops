import { z } from 'zod';
import type { Db } from '../db.ts';
import { epochMs, isoFromMs, queryRows } from '../db.ts';
import { notFound } from '../errors.ts';
import type { ContainerEvents } from '../schemas.ts';
import { ContainerEventsSchema } from '../schemas.ts';
import type { CallContext, OperationResult } from './support.ts';

const ContainerExistsSchema = z.object({ container_no: z.string() });

const EventRowSchema = z.object({
  event_id: z.string(),
  event_type: z.string(),
  occurred_at_ms: z.number(),
  location: z.string(),
  measured_kg: z.number().nullable(),
  note: z.string().nullable(),
});

/** Terminal events of one container, oldest first. Weighbridge events carry the measured weight. */
export async function listContainerEvents(
  db: Db,
  ctx: CallContext,
  input: { readonly reference: string; readonly containerNo: string },
): Promise<OperationResult<ContainerEvents>> {
  const scope = { dataset: ctx.dataset, reference: input.reference, container_no: input.containerNo };
  const [containers, events] = await Promise.all([
    queryRows(
      db,
      ContainerExistsSchema,
      `SELECT container_no FROM containers
        WHERE dataset = :dataset AND reference = :reference AND container_no = :container_no`,
      scope,
    ),
    queryRows(
      db,
      EventRowSchema,
      `SELECT event_id, event_type, ${epochMs('occurred_at')} AS occurred_at_ms, location, measured_kg, note
         FROM container_events
        WHERE dataset = :dataset AND reference = :reference AND container_no = :container_no
        ORDER BY occurred_at, event_id`,
      scope,
    ),
  ]);

  // An empty list would be ambiguous between "no events yet" and "no such container", so the two are told apart.
  if (containers.length === 0) {
    throw notFound(
      'CONTAINER_NOT_FOUND',
      `Container ${input.containerNo} is not part of shipment ${input.reference}.`,
    );
  }

  return {
    status: 200,
    body: ContainerEventsSchema.parse({
      reference: input.reference,
      containerNo: input.containerNo,
      events: events.map((event) => ({
        eventId: event.event_id,
        type: event.event_type,
        occurredAt: isoFromMs(event.occurred_at_ms),
        location: event.location,
        measuredKg: event.measured_kg,
        note: event.note,
      })),
    }),
  };
}
