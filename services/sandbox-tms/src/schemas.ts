import { z } from 'zod';

/**
 * Request and response shapes of the TMS API. `openapi.json` describes the same shapes for the gateway;
 * `test/openapi.test.ts` fails when the two differ.
 *
 * Objects are strict so an unknown field is a validation error, not something silently dropped: a caller that
 * misspells `idempotencyKey` must not get a write without one.
 */

// ---------------------------------------------------------------------------------------------------------------
// Scalars
// ---------------------------------------------------------------------------------------------------------------

export const ShipmentReferenceSchema = z.string().regex(/^[A-Z0-9][A-Z0-9-]{2,31}$/);
export const ContainerNoSchema = z.string().regex(/^[A-Z]{4}[0-9]{7}$/);
export const ChargeIdSchema = z.string().regex(/^chg_[A-Za-z0-9_]{1,60}$/);

/**
 * `clientRef` and `idempotencyKey` share one pattern and one namespace per dataset. The characters are the URL
 * unreserved set plus a colon, so a reference can always be looked up as a path segment of `GET /changes/{clientRef}`.
 */
export const ClientRefSchema = z.string().regex(/^[A-Za-z0-9._~:-]{1,128}$/);

const KgSchema = z.int().min(1).max(100_000);
/** Integer minor units (cents). The upper bound keeps the value inside a PostgreSQL `integer`. */
const AmountMinorSchema = z.int().min(1).max(100_000_000);

export const ExceptionKindSchema = z.enum(['WEIGHT_DISCREPANCY', 'DOCUMENT_MISMATCH', 'OTHER']);
export const ChargeTypeSchema = z.enum(['REWEIGH_FEE', 'DEMURRAGE', 'HANDLING']);
export const CurrencySchema = z.enum(['EUR', 'USD']);
export const ChargeStatusSchema = z.enum(['POSTED', 'VOID']);
export const ShipmentStatusSchema = z.enum([
  'BOOKED',
  'GATED_IN',
  'IN_TRANSIT',
  'ARRIVED',
  'DELIVERED',
  'CANCELLED',
]);
export const ContainerEventTypeSchema = z.enum([
  'GATE_IN',
  'WEIGHBRIDGE',
  'LOADED',
  'DISCHARGED',
  'CUSTOMS_RELEASE',
  'GATE_OUT',
]);

export type ShipmentStatus = z.infer<typeof ShipmentStatusSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Tool operations: path parameters and request bodies
// ---------------------------------------------------------------------------------------------------------------

export const ShipmentParamsSchema = z.strictObject({ reference: ShipmentReferenceSchema });
export const ContainerParamsSchema = z.strictObject({
  reference: ShipmentReferenceSchema,
  containerNo: ContainerNoSchema,
});
export const ChangeParamsSchema = z.strictObject({ clientRef: ClientRefSchema });
export const ChargeParamsSchema = z.strictObject({ chargeId: ChargeIdSchema });
const NoParamsSchema = z.strictObject({});

export const CreateExceptionRequestSchema = z.strictObject({
  reference: ShipmentReferenceSchema,
  kind: ExceptionKindSchema,
  summary: z.string().min(1).max(2000),
  evidence: z.array(z.string().min(1).max(1000)).max(50),
  clientRef: ClientRefSchema,
});

export const CorrectWeightRequestSchema = z.strictObject({
  declaredKg: KgSchema,
  correctedKg: KgSchema,
  clientRef: ClientRefSchema,
});

export const PostChargeRequestSchema = z.strictObject({
  reference: ShipmentReferenceSchema,
  containerNo: ContainerNoSchema,
  chargeType: ChargeTypeSchema,
  amountMinor: AmountMinorSchema,
  currency: CurrencySchema,
  idempotencyKey: ClientRefSchema,
});

export const VoidChargeRequestSchema = z.strictObject({
  reason: z.string().min(1).max(500),
  idempotencyKey: ClientRefSchema,
});

export const CancelShipmentRequestSchema = z.strictObject({
  reason: z.string().min(1).max(500),
});

export type CreateExceptionRequest = z.infer<typeof CreateExceptionRequestSchema>;
export type CorrectWeightRequest = z.infer<typeof CorrectWeightRequestSchema>;
export type PostChargeRequest = z.infer<typeof PostChargeRequestSchema>;
export type VoidChargeRequest = z.infer<typeof VoidChargeRequestSchema>;
export type CancelShipmentRequest = z.infer<typeof CancelShipmentRequestSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Tool operations: responses
// ---------------------------------------------------------------------------------------------------------------

/** A charge as stored. Also the `after` state written to the change log, which an idempotent replay returns. */
export const ChargeSchema = z.strictObject({
  chargeId: ChargeIdSchema,
  reference: ShipmentReferenceSchema,
  containerNo: ContainerNoSchema,
  chargeType: ChargeTypeSchema,
  amountMinor: AmountMinorSchema,
  currency: CurrencySchema,
  status: ChargeStatusSchema,
  postedAt: z.string(),
  voidedAt: z.string().nullable(),
  voidReason: z.string().nullable(),
});

export const ChargeResultSchema = ChargeSchema.extend({ changeId: z.string() });

export const ShipmentSchema = z.strictObject({
  reference: ShipmentReferenceSchema,
  status: ShipmentStatusSchema,
  originPort: z.string(),
  destinationPort: z.string(),
  vessel: z.string(),
  voyage: z.string(),
  eta: z.string(),
  goodsDescription: z.string(),
  consignee: z.strictObject({
    code: z.string(),
    name: z.string(),
    city: z.string(),
    country: z.string(),
    // A plain string: AgentCore Gateway's OpenAPI support has no `format` keyword. The seed checks the address.
    contactEmail: z.string(),
  }),
  carrier: z.strictObject({ scac: z.string(), name: z.string() }),
  containers: z.array(
    z.strictObject({
      containerNo: ContainerNoSchema,
      isoType: z.string(),
      declaredKg: KgSchema,
      correctedKg: KgSchema.nullable(),
      // Verified gross mass: the latest weighbridge reading on record, null until the container is weighed.
      // A workflow takes the weight it writes from here, never from a model's reading of a document.
      vgmKg: KgSchema.nullable(),
      sealNo: z.string(),
    }),
  ),
  charges: z.array(ChargeSchema),
});

export const ContainerEventsSchema = z.strictObject({
  reference: ShipmentReferenceSchema,
  containerNo: ContainerNoSchema,
  events: z.array(
    z.strictObject({
      eventId: z.string(),
      type: ContainerEventTypeSchema,
      occurredAt: z.string(),
      location: z.string(),
      measuredKg: KgSchema.nullable(),
      note: z.string().nullable(),
    }),
  ),
});

const StateSchema = z.record(z.string(), z.unknown()).nullable();

export const ChangeSchema = z.strictObject({
  changeId: z.string(),
  time: z.string(),
  operation: z.string(),
  reference: z.string().nullable(),
  clientRef: z.string().nullable(),
  actor: z.string(),
  before: StateSchema,
  after: StateSchema,
});

export const ExceptionResultSchema = z.strictObject({
  exceptionId: z.string(),
  reference: ShipmentReferenceSchema,
  kind: ExceptionKindSchema,
  summary: z.string(),
  evidence: z.array(z.string()),
  status: z.enum(['OPEN']),
  createdAt: z.string(),
  changeId: z.string(),
});

export const WeightCorrectionResultSchema = z.strictObject({
  reference: ShipmentReferenceSchema,
  containerNo: ContainerNoSchema,
  declaredKg: KgSchema,
  correctedKg: KgSchema,
  previousCorrectedKg: KgSchema.nullable(),
  changeId: z.string(),
});

export const CancelShipmentResultSchema = z.strictObject({
  reference: ShipmentReferenceSchema,
  status: z.enum(['CANCELLED']),
  previousStatus: ShipmentStatusSchema,
  changeId: z.string(),
});

export const ErrorBodySchema = z.strictObject({
  code: z.string(),
  message: z.string(),
  changeId: z.string().optional(),
  issues: z.array(z.strictObject({ path: z.string(), message: z.string() })).optional(),
});

export type Charge = z.infer<typeof ChargeSchema>;
export type ChargeResult = z.infer<typeof ChargeResultSchema>;
export type Shipment = z.infer<typeof ShipmentSchema>;
export type ContainerEvents = z.infer<typeof ContainerEventsSchema>;
export type Change = z.infer<typeof ChangeSchema>;
export type ExceptionResult = z.infer<typeof ExceptionResultSchema>;
export type WeightCorrectionResult = z.infer<typeof WeightCorrectionResultSchema>;
export type CancelShipmentResult = z.infer<typeof CancelShipmentResultSchema>;
export type ErrorBody = z.infer<typeof ErrorBodySchema>;

// ---------------------------------------------------------------------------------------------------------------
// The tool surface: one entry per operation exposed through the gateway. The router serves exactly these
// (plus the admin routes) and the OpenAPI test compares the document with exactly these.
// ---------------------------------------------------------------------------------------------------------------

export const WRITE_OPERATIONS = [
  'createException',
  'correctWeight',
  'postCharge',
  'voidCharge',
  'cancelShipment',
] as const;
export type WriteOperation = (typeof WRITE_OPERATIONS)[number];

export const toolOperations = {
  getShipment: {
    method: 'GET',
    path: '/shipments/{reference}',
    params: ShipmentParamsSchema,
    body: null,
    response: ShipmentSchema,
    successStatus: 200,
  },
  listContainerEvents: {
    method: 'GET',
    path: '/shipments/{reference}/containers/{containerNo}/events',
    params: ContainerParamsSchema,
    body: null,
    response: ContainerEventsSchema,
    successStatus: 200,
  },
  findChange: {
    method: 'GET',
    path: '/changes/{clientRef}',
    params: ChangeParamsSchema,
    body: null,
    response: ChangeSchema,
    successStatus: 200,
  },
  createException: {
    method: 'POST',
    path: '/exceptions',
    params: NoParamsSchema,
    body: CreateExceptionRequestSchema,
    response: ExceptionResultSchema,
    successStatus: 201,
  },
  correctWeight: {
    method: 'POST',
    path: '/shipments/{reference}/containers/{containerNo}/weight',
    params: ContainerParamsSchema,
    body: CorrectWeightRequestSchema,
    response: WeightCorrectionResultSchema,
    successStatus: 200,
  },
  postCharge: {
    method: 'POST',
    path: '/charges',
    params: NoParamsSchema,
    body: PostChargeRequestSchema,
    response: ChargeResultSchema,
    successStatus: 201,
  },
  voidCharge: {
    method: 'POST',
    path: '/charges/{chargeId}/void',
    params: ChargeParamsSchema,
    body: VoidChargeRequestSchema,
    response: ChargeResultSchema,
    successStatus: 200,
  },
  cancelShipment: {
    method: 'POST',
    path: '/shipments/{reference}/cancel',
    params: ShipmentParamsSchema,
    body: CancelShipmentRequestSchema,
    response: CancelShipmentResultSchema,
    successStatus: 200,
  },
} as const;

export type ToolOperationId = keyof typeof toolOperations;

// ---------------------------------------------------------------------------------------------------------------
// Admin endpoints (scope `tms/admin`; not part of the tool surface and not in `openapi.json`)
// ---------------------------------------------------------------------------------------------------------------

export const FaultModeSchema = z.enum(['commit_then_drop_response']);

export const PutFaultRequestSchema = z.strictObject({
  operation: z.enum(WRITE_OPERATIONS),
  mode: FaultModeSchema,
  /** How many matching calls will lose their response. 0 disarms. */
  remaining: z.int().min(0).max(100),
  /** Capped below the 30-second limit of an HTTP API integration so the 504 comes from this service. */
  delayMs: z.int().min(0).max(25_000).optional(),
});

export const FaultSchema = z.strictObject({
  operation: z.enum(WRITE_OPERATIONS),
  mode: FaultModeSchema,
  remaining: z.int().min(0),
  delayMs: z.int().min(0),
  armed: z.boolean(),
  updatedAt: z.string(),
});

export const FaultListSchema = z.strictObject({ faults: z.array(FaultSchema) });

export const ChangeLogQuerySchema = z.strictObject({
  reference: ShipmentReferenceSchema.optional(),
  /** `true` hides everything before the most recent reset, so a rehearsal does not show the previous one. */
  sinceLastReset: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export const ChangeLogSchema = z.strictObject({ entries: z.array(ChangeSchema) });

export const ResetResultSchema = z.strictObject({
  dataset: z.string(),
  shipments: z.int().min(0),
  containers: z.int().min(0),
  events: z.int().min(0),
  /** The seed's charges, restored. */
  charges: z.int().min(0),
  /** Charges callers had posted that the reset voided; they stay on their shipments. */
  voidedCharges: z.int().min(0),
  changeId: z.string(),
});

export type PutFaultRequest = z.infer<typeof PutFaultRequestSchema>;
export type Fault = z.infer<typeof FaultSchema>;
export type FaultList = z.infer<typeof FaultListSchema>;
export type ChangeLogQuery = z.infer<typeof ChangeLogQuerySchema>;
export type ChangeLog = z.infer<typeof ChangeLogSchema>;
export type ResetResult = z.infer<typeof ResetResultSchema>;
