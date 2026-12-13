import { z } from 'zod';
import { DurableLimitSchema } from './bundle.ts';
import {
  ConnectionIdSchema,
  EnvironmentSchema,
  LaneSchema,
  McpToolNameSchema,
  PersonaSchema,
  type RunId,
  RunIdSchema,
  StepIdSchema,
  TenantIdSchema,
  ToolTargetSchema,
  VersionedRefSchema,
} from './ids.ts';
import { UsdCentsSchema } from './money.ts';
import { EpochSecondsSchema, Sha256HexSchema } from './primitives.ts';
import { TOKEN_TYPES } from './signed-envelope.ts';

/**
 * The signed run context (§6.5, §9.1). The executor signs one per step with the cell's KMS key and attaches
 * it to every gateway call of that step; for an agent step it is handed to the agent host when the session
 * is created. The request interceptor verifies it with the public key and denies the call on any mismatch.
 * A model never sees it and cannot change it: the MCP client's headers are fixed at session creation.
 *
 * It travels as a `SignedEnvelope` in the `runContext` header. Claim names are short because the token is
 * sent on every call.
 */
export const RunContextClaimsSchema = z.strictObject({
  typ: z.literal(TOKEN_TYPES.runContext),
  /** The cell that issued it, for example `bosun-demo`. The interceptor accepts only its own cell. */
  iss: z.string().min(1).max(64),
  /** Tenant. Must equal the tenant the interceptor was deployed for. */
  tid: TenantIdSchema,
  /** Environment. Must equal the environment of the gateway. */
  env: EnvironmentSchema,
  /** Run id. */
  run: RunIdSchema,
  /** The step this context is for. Must equal the `stepId` header. */
  step: StepIdSchema,
  /**
   * The lane the signer made the context for. The interceptor takes the lane from here, because whether
   * the gateway verified the inbound token before the interceptor runs is not documented, and an unverified
   * claim never decides anything. Optional in the schema so contexts signed before it existed still parse;
   * the interceptor refuses a context without it.
   */
  lane: LaneSchema.optional(),
  /** Workflow name and version: `manifest-discrepancy@7`. */
  wfv: VersionedRefSchema,
  /** Hash of the release bundle the run was started on. */
  bundle: Sha256HexSchema,
  /** Who or what started the run: a user id, or the id of the authenticated trigger endpoint. */
  ini: z.string().min(1).max(128),
  /** The persona the run acts for ("on behalf of"). The agent host assumes its role for context queries. */
  obo: PersonaSchema,
  /** The tools this step may call. A call of any other tool is denied. */
  tools: z.array(McpToolNameSchema),
  /**
   * The connection behind each target of `tools`, as deployed when the context was signed. It is part of
   * the action hash, so an approval given for one connection cannot be spent on another.
   */
  conn: z.record(ToolTargetSchema, ConnectionIdSchema),
  /** Durable limits per tool for this run, checked against the ledger's counters. */
  limits: z.record(McpToolNameSchema, DurableLimitSchema),
  /** The run's cost ceiling in whole US cents. */
  budget: UsdCentsSchema,
  /** The run's deadline. Calls after it are denied. */
  deadline: EpochSecondsSchema,
  /**
   * Policy-session generation. It starts at 0 and grows by one each time a policy change invalidates the
   * session (HTTP 409); the ledger's counters carry over, so a policy change cannot reset a limit.
   */
  gen: z.int().nonnegative(),
  /** Issued at. */
  iat: EpochSecondsSchema,
  /** Expiry. Short: a context outlives one step attempt, not a run. */
  exp: EpochSecondsSchema,
});
export type RunContextClaims = z.infer<typeof RunContextClaimsSchema>;

/** Longest lifetime of a run context, in seconds. Covers the longest step time-out (an agent step, 300 s). */
export const RUN_CONTEXT_MAX_TTL_SECONDS = 900;

/**
 * Header names on a gateway call. The gateway passes request headers to the interceptor only when
 * `passRequestHeaders` is true on the interceptor configuration.
 */
export const GATEWAY_HEADERS = {
  /** The signed run context, as a compact `SignedEnvelope`. */
  runContext: 'x-bosun-run-context',
  /** The step making the call. Must equal the `step` claim. */
  stepId: 'x-bosun-step-id',
  /** The platform-derived idempotency key of a write. The interceptor copies it into the tool's key argument. */
  idempotencyKey: 'x-bosun-idempotency-key',
  /** The approval token, as a compact `SignedEnvelope`. Required in the `approved` lane, refused elsewhere. */
  approvalToken: 'x-bosun-approval-token',
  /**
   * AWS header that names the policy session for temporal conditions. The gateway does not generate it, and
   * a request without it fails when the engine holds a temporal policy.
   */
  policySessionId: 'x-amzn-bedrock-agentcore-policy-session-id',
} as const;

/**
 * The policy session id for a run: the run id itself for generation 0, so that spans and decisions join on
 * the run id, and `<runId>-g<n>` after a policy change invalidated the previous session.
 */
export function policySessionId(run: RunId, generation: number): string {
  return generation === 0 ? run : `${run}-g${generation}`;
}
