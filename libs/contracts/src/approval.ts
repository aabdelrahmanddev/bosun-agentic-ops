import { z } from 'zod';
import { ActionSchema } from './action.ts';
import {
  ApprovalIdSchema,
  EnvironmentSchema,
  RoleNameSchema,
  RunIdSchema,
  StepIdSchema,
  TenantIdSchema,
  UserIdSchema,
} from './ids.ts';
import { MoneySchema } from './money.ts';
import { EpochSecondsSchema, IsoDateTimeSchema, Sha256HexSchema } from './primitives.ts';
import { TOKEN_TYPES } from './signed-envelope.ts';

/**
 * Human approvals (§6.9, TD-15). A request is created by the executor when a step's `onDeny` asks for one,
 * or by an explicit `approval` step. The decision is taken in the web inbox, checked by the approval policy
 * (role, limit, separation of duties) and recorded with a conditional write.
 */

/**
 * - `pending`: waiting for the first role.
 * - `escalated`: the first expiry passed; waiting for `escalateTo`.
 * - `approved` / `rejected`: decided. Final.
 * - `expired`: nobody decided in time. Final; the run takes the step's failure branch.
 */
export const APPROVAL_STATES = ['pending', 'approved', 'rejected', 'expired', 'escalated'] as const;
export const ApprovalStateSchema = z.enum(APPROVAL_STATES);
export type ApprovalState = z.infer<typeof ApprovalStateSchema>;

/** The state machine. A state that maps to an empty list is final. */
export const APPROVAL_TRANSITIONS: Readonly<Record<ApprovalState, readonly ApprovalState[]>> = {
  pending: ['approved', 'rejected', 'escalated', 'expired'],
  escalated: ['approved', 'rejected', 'expired'],
  approved: [],
  rejected: [],
  expired: [],
};

export function canTransitionApproval(from: ApprovalState, to: ApprovalState): boolean {
  return APPROVAL_TRANSITIONS[from].includes(to);
}

/**
 * Why a person is asked.
 * - `policy_denial`: policy denied a deterministic step's call and the step's `onDeny` asks for approval.
 *   `action` is the denied call; on approval a token is minted and the call is repeated in the `approved` lane.
 * - `gate`: an explicit `approval` step. There is no tool call and no token; the step leaves through
 *   `approved` or `rejected`.
 */
export const ApprovalOriginSchema = z.enum(['policy_denial', 'gate']);
export type ApprovalOrigin = z.infer<typeof ApprovalOriginSchema>;

export const ApprovalRequestSchema = z.object({
  approvalId: ApprovalIdSchema,
  tenantId: TenantIdSchema,
  environment: EnvironmentSchema,
  runId: RunIdSchema,
  stepId: StepIdSchema,
  /** Which element of a `foreach` the request is for. */
  itemKey: z.string().min(1).optional(),
  origin: ApprovalOriginSchema,
  /**
   * The exact call the approver is asked to allow, for `policy_denial`. The registry keeps only its hash
   * and `actionRef`; the API reads the action from the tenant's bucket when an authorised user opens the
   * request, and leaves it out of lists.
   */
  action: ActionSchema.optional(),
  /** Object key of the canonical action in the tenant's bucket. Present for `policy_denial`. */
  actionRef: z.string().min(1).optional(),
  /**
   * What the decision is bound to. For `policy_denial`, the hash of `action`. For `gate`, the hash of the
   * canonical JSON of `{ tenantId, environment, runId, stepId, input }` with the step's resolved input.
   */
  actionHash: Sha256HexSchema,
  /** One line for the inbox: "Post re-weigh fee €180.00 for MSKU1234565 on HF-SEA-10023". */
  summary: z.string().min(1).max(500),
  /** Why a human is needed: the denial, or the workflow rule. */
  reason: z.string().min(1).max(1000),
  /** The amount at stake, compared with the approver's limit. */
  amount: MoneySchema.optional(),
  /** Object keys in the tenant's bucket of the evidence shown to the approver. */
  evidenceRefs: z.array(z.string().min(1)),
  /** The role an approver must hold now. Becomes `escalateTo` once escalated. */
  requiredRole: RoleNameSchema,
  /** Name of the membership attribute that holds the approver's limit in minor units. */
  limitAttr: z.string().min(1).optional(),
  escalateTo: RoleNameSchema.optional(),
  state: ApprovalStateSchema,
  /** Who started the run and who authored the workflow version: neither may approve. */
  requestedBy: z.string().min(1),
  authoredBy: UserIdSchema,
  createdAt: IsoDateTimeSchema,
  /** When the current role's time runs out. */
  expiresAt: IsoDateTimeSchema,
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

/**
 * What the executor sends to the approval service to open a request, while the step waits on a task token.
 * It carries references and hashes, not the action itself: payloads stay in the tenant's slice.
 */
export const ApprovalRequestMessageSchema = ApprovalRequestSchema.omit({
  state: true,
  createdAt: true,
  action: true,
}).extend({
  /** The Step Functions task token the approval service answers with `SendTaskSuccess` or `SendTaskFailure`. */
  taskToken: z.string().min(1),
  /** Queue delivery order is independent of the order of the waiting tasks. */
  stage: z.enum(['first', 'escalated']).default('first'),
  attempt: z.int().nonnegative().max(2147483647).default(0),
});
export type ApprovalRequestMessage = z.infer<typeof ApprovalRequestMessageSchema>;

export const ApprovalVerdictSchema = z.enum(['approve', 'reject']);
export type ApprovalVerdict = z.infer<typeof ApprovalVerdictSchema>;

export const ApprovalDecisionSchema = z.object({
  approvalId: ApprovalIdSchema,
  verdict: ApprovalVerdictSchema,
  decidedBy: UserIdSchema,
  /** The approver's reason, kept in the audit trail. Required for a rejection, optional for an approval. */
  reason: z.string().min(1).max(1000).optional(),
  decidedAt: IsoDateTimeSchema,
  /** The nonce of the token minted for an approved `policy_denial`, to link the ledger entry. */
  tokenNonce: z.string().min(1).optional(),
});
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

/**
 * Claims of the approval token. The approval service signs it with its KMS key after an approving decision;
 * the executor sends it in the `approvalToken` header in the `approved` lane. The request interceptor checks
 * the signature, that `ah` equals the hash of the action it is about to let through, that the token has not
 * expired, and burns `nonce` in the ledger with a conditional write, so a token works once.
 */
export const ApprovalTokenClaimsSchema = z.strictObject({
  typ: z.literal(TOKEN_TYPES.approval),
  /** The cell that issued it. */
  iss: z.string().min(1).max(64),
  tid: TenantIdSchema,
  env: EnvironmentSchema,
  run: RunIdSchema,
  step: StepIdSchema,
  /** Approval id. */
  aid: ApprovalIdSchema,
  /** Action hash the approval is bound to. */
  ah: Sha256HexSchema,
  /** The approver. */
  apr: UserIdSchema,
  /** Single-use nonce: 128 random bits, base64url. */
  nonce: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/),
  iat: EpochSecondsSchema,
  exp: EpochSecondsSchema,
});
export type ApprovalTokenClaims = z.infer<typeof ApprovalTokenClaimsSchema>;
