import { z } from 'zod';
import {
  EnvironmentSchema,
  IdempotencyKeySchema,
  McpToolNameSchema,
  RunIdSchema,
  StepIdSchema,
  TenantIdSchema,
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
