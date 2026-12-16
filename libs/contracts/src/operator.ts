import { z } from 'zod';
import { OperatorTaskOutputSchema } from './execution.ts';
import {
  EnvironmentSchema,
  IdempotencyKeySchema,
  McpToolNameSchema,
  OperatorRequestIdSchema,
  RunIdSchema,
  StepIdSchema,
  TenantIdSchema,
  UserIdSchema,
} from './ids.ts';
import { LedgerStateSchema } from './ledger.ts';
import { IsoDateTimeSchema, Sha256HexSchema } from './primitives.ts';

/**
 * What the executor puts on the cell's request queue when a run parks for an operator (the `operator` task of
 * the compiled state machine, §6.3): a denied call whose step escalates, or a write whose outcome nobody can
 * establish automatically. It shares the queue with `ApprovalRequestMessage`, told apart by `kind`; the
 * control plane keeps the task token and answers it with `OperatorTaskOutput` once a person decided.
 *
 * Like the approval message it carries references and hashes, never the call's input or result.
 */
export const OperatorRequestMessageSchema = z.strictObject({
  kind: z.literal('operator'),
  tenantId: TenantIdSchema,
  environment: EnvironmentSchema,
  runId: RunIdSchema,
  stepId: StepIdSchema,
  itemKey: z.string().min(1).max(64).optional(),
  reason: z.enum(['denied', 'outcome_unknown']),
  /** The tool whose call needs a person. */
  tool: McpToolNameSchema.optional(),
  /** For an open write: the ledger entry a person settles. */
  idempotencyKey: IdempotencyKeySchema.optional(),
  actionHash: Sha256HexSchema.optional(),
  ledgerState: LedgerStateSchema.optional(),
  requestedAt: IsoDateTimeSchema,
  taskToken: z.string().min(1),
});
export type OperatorRequestMessage = z.infer<typeof OperatorRequestMessageSchema>;

/**
 * `open` until a person decides; `superseded` when a later park of the same step sent a new task token, which is
 * then the only one that still resumes the run.
 */
export const OperatorRequestStateSchema = z.enum(['open', 'decided', 'superseded']);
export type OperatorRequestState = z.infer<typeof OperatorRequestStateSchema>;

/** An operator request as the registry keeps and shows it: the message without the task token. */
export const OperatorRequestSchema = OperatorRequestMessageSchema.omit({
  kind: true,
  taskToken: true,
}).extend({
  requestId: OperatorRequestIdSchema,
  state: OperatorRequestStateSchema,
  createdAt: IsoDateTimeSchema,
});
export type OperatorRequest = z.infer<typeof OperatorRequestSchema>;

/** A person's answer to an operator request. It is sent to the parked run as `OperatorTaskOutput`. */
export const OperatorDecisionSchema = z.object({
  requestId: OperatorRequestIdSchema,
  decision: OperatorTaskOutputSchema.shape.decision,
  decidedBy: UserIdSchema,
  reason: z.string().min(1).max(1000),
  decidedAt: IsoDateTimeSchema,
});
export type OperatorDecision = z.infer<typeof OperatorDecisionSchema>;
