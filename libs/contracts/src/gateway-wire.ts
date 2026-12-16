import { z } from 'zod';
import { ErrorCodeSchema } from './errors.ts';
import {
  ConnectionIdSchema,
  type Environment,
  EnvironmentSchema,
  IdempotencyKeySchema,
  McpToolNameSchema,
  type TenantId,
  TenantIdSchema,
  ToolTargetSchema,
  UserIdSchema,
  VersionedRefSchema,
} from './ids.ts';
import { LedgerStateSchema } from './ledger.ts';
import { IsoDateTimeSchema, Sha256HexSchema } from './primitives.ts';

/**
 * What the gateway interceptors put on the wire for the caller of a tool (the step executor or the agent
 * host), on top of the MCP result the target produced.
 *
 * A call the interceptor stops is answered with an MCP tool result with `isError: true` whose only content
 * is one text block holding `GatewayErrorBody` as JSON. The JSON form, rather than a free text, lets
 * `isPolicyDenied` in `libs/core` recognise a refusal by its code, and lets the executor map the code to a
 * step error with `toStepError`. Nothing internal is in it: a stable code, a fixed message, and only the
 * details the caller needs for its next move.
 *
 * Every result of a write that passed the ledger carries `_meta.bosun` (`GatewayLedgerMeta`), so the caller
 * knows the key the platform used and whether the answer was replayed from the ledger.
 */

/** The key of the platform's entry in an MCP result's `_meta`. */
export const GATEWAY_META_KEY = 'bosun';

/** Details of a refusal. Each field is present only for the codes that need it. */
export const GatewayErrorDetailsSchema = z.object({
  /**
   * Which check refused the call, as a stable identifier (`run_context.expired`, `ledger.in_flight`,
   * `approval.wrong_action`, ...). For logs, events and the operator view; never a decision input.
   */
  reason: z.string().min(1).max(80),
  idempotencyKey: IdempotencyKeySchema.optional(),
  /** `attempts` of the ledger entry, for `reconcile_required` and `tool_outcome_unknown`. */
  attempt: z.int().positive().optional(),
  ledgerState: LedgerStateSchema.optional(),
  /** For `reconcile_required` with a lookup: the read to run, and the argument that takes the key. */
  reconcile: z.object({ tool: McpToolNameSchema, keyArgument: z.string().min(1) }).optional(),
});
export type GatewayErrorDetails = z.infer<typeof GatewayErrorDetailsSchema>;

export const GatewayErrorBodySchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    message: z.string().min(1).max(300),
    details: GatewayErrorDetailsSchema,
  }),
});
export type GatewayErrorBody = z.infer<typeof GatewayErrorBodySchema>;

/** `_meta.bosun` of the result of a write that passed the ledger. */
export const GatewayLedgerMetaSchema = z.object({
  idempotencyKey: IdempotencyKeySchema,
  ledgerState: LedgerStateSchema,
  /** True when the gateway answered with the recorded result and the target was not called. */
  replayed: z.boolean(),
  /** Object key of the recorded result, under the tenant's payload prefix. */
  resultRef: z.string().min(1).optional(),
});
export type GatewayLedgerMeta = z.infer<typeof GatewayLedgerMetaSchema>;

// --- Deployment record -----------------------------------------------------------------------------

/**
 * What is deployed in a tenant environment, as the step executor needs it at run time and cannot read from
 * the registry (it serves every tenant of a pool account and holds no database access):
 * - `connections`: the connection behind each gateway target. The run context's `conn` claim is read from
 *   here when the executor signs, so an approval given for one connection cannot be spent on another (the
 *   connection id is part of the action hash).
 * - `bundles`: who authored each deployed workflow version. An approval request names the author, who may
 *   not approve it; without an entry the executor opens no request rather than guess.
 *
 * The deployer writes it with every deploy and every connection change, next to the bundles it already
 * stores; the executor reads it through the tenant session.
 */
export const DeploymentRecordSchema = z.object({
  tenantId: TenantIdSchema,
  environment: EnvironmentSchema,
  connections: z.record(ToolTargetSchema, ConnectionIdSchema),
  bundles: z.record(Sha256HexSchema, z.object({ workflow: VersionedRefSchema, authoredBy: UserIdSchema })),
  updatedAt: IsoDateTimeSchema,
});
export type DeploymentRecord = z.infer<typeof DeploymentRecordSchema>;

/**
 * `<tenant>/bundles/<environment>/deployment.json`. Under the bundle prefix because the deployer writes there
 * already and the tenant session may read it; it cannot collide with `<tenant>/bundles/<hash>.json`.
 */
export function deploymentRecordObjectKey(tenantId: TenantId, environment: Environment): string {
  return `${tenantId}/bundles/${environment}/deployment.json`;
}
