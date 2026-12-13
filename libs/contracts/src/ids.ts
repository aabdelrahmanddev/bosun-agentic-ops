import { z } from 'zod';
import { PlatformError } from './errors.ts';

/**
 * Identifiers. The security-relevant ones are branded: a `TenantId` can only be obtained by parsing, so a
 * plain string from a request body cannot be passed where a verified id is expected.
 *
 * Length limits are chosen so that the resource names built from them in `deployment.ts` fit AWS limits
 * (a state machine name has 80 characters, an IAM role name 64).
 */

const SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const ULID = '[0-9A-HJKMNP-TV-Z]{26}';

const slug = (max: number) =>
  z.string().min(2).max(max).regex(SLUG, 'expected lower-case words joined by "-"');

/** A tenant. Appears in resource names, partition keys, object prefixes and IAM session tags. */
export const TenantIdSchema = slug(20).brand<'TenantId'>();
export type TenantId = z.infer<typeof TenantIdSchema>;

/** A person, as the `sub` of the identity provider's token. */
export const UserIdSchema = z.string().min(1).max(128).brand<'UserId'>();
export type UserId = z.infer<typeof UserIdSchema>;

/**
 * A run: `run_` followed by a ULID. It is also the Step Functions execution name (which makes a repeated
 * start a no-op) and the policy session id of generation 0.
 */
export const RunIdSchema = z
  .string()
  .regex(new RegExp(`^run_${ULID}$`), 'expected "run_" followed by a ULID')
  .brand<'RunId'>();
export type RunId = z.infer<typeof RunIdSchema>;

/** A workflow's name, unique per tenant: `manifest-discrepancy`. */
export const WorkflowNameSchema = slug(40).brand<'WorkflowName'>();
export type WorkflowName = z.infer<typeof WorkflowNameSchema>;

/** A step's id, unique within a Workflow Spec: `post-fees`. */
export const StepIdSchema = slug(40).brand<'StepId'>();
export type StepId = z.infer<typeof StepIdSchema>;

/** An agent definition's name, unique within a Workflow Spec: `discrepancy-investigator`. */
export const AgentNameSchema = slug(40).brand<'AgentName'>();
export type AgentName = z.infer<typeof AgentNameSchema>;

/** An approval request: `apr_` followed by a ULID. */
export const ApprovalIdSchema = z
  .string()
  .regex(new RegExp(`^apr_${ULID}$`), 'expected "apr_" followed by a ULID')
  .brand<'ApprovalId'>();
export type ApprovalId = z.infer<typeof ApprovalIdSchema>;

/** An operator request (a run parked for a person, §6.9): `opr_` followed by a ULID. */
export const OperatorRequestIdSchema = z
  .string()
  .regex(new RegExp(`^opr_${ULID}$`), 'expected "opr_" followed by a ULID')
  .brand<'OperatorRequestId'>();
export type OperatorRequestId = z.infer<typeof OperatorRequestIdSchema>;

/** A policy in the registry: `pol_` followed by a ULID. Not the policy engine's own id. */
export const PolicyIdSchema = z
  .string()
  .regex(new RegExp(`^pol_${ULID}$`), 'expected "pol_" followed by a ULID')
  .brand<'PolicyId'>();
export type PolicyId = z.infer<typeof PolicyIdSchema>;

/** A connection to a tenant system: `con_` followed by a ULID. */
export const ConnectionIdSchema = z
  .string()
  .regex(new RegExp(`^con_${ULID}$`), 'expected "con_" followed by a ULID')
  .brand<'ConnectionId'>();
export type ConnectionId = z.infer<typeof ConnectionIdSchema>;

/**
 * The persona a run acts for (`svc-ocean-import`). It names an IAM role in the tenant's slice; context
 * queries are signed with that role, so the data layer filters what the agent can read.
 */
export const PersonaSchema = slug(24);
export type Persona = z.infer<typeof PersonaSchema>;

/**
 * A role name. The platform roles are listed in `registry.ts`; a tenant adds its own approver roles
 * (`ops-approver`), which a Workflow Spec refers to.
 */
export const RoleNameSchema = slug(40);
export type RoleName = z.infer<typeof RoleNameSchema>;

// --- Versioned references ---------------------------------------------------------------------------

/**
 * `name@version`, the way a spec refers to a workflow version, an agent version or an ontology version
 * (`manifest-discrepancy@7`, `discrepancy-investigator@5`, `hf-ontology@12`).
 */
export const VersionedRefSchema = z
  .string()
  .max(60)
  .regex(
    /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*@[1-9][0-9]*$/,
    'expected "name@version", for example "hf-ontology@12"',
  );
export type VersionedRef = z.infer<typeof VersionedRefSchema>;

/** A version number of a workflow, agent, ontology or pack. Starts at 1 and only grows. */
export const VersionNumberSchema = z.int().min(1);

export function versionedRef(name: string, version: number): VersionedRef {
  return VersionedRefSchema.parse(`${name}@${version}`);
}

export function parseVersionedRef(ref: string): { name: string; version: number } {
  const parsed = VersionedRefSchema.parse(ref);
  const at = parsed.lastIndexOf('@');
  return { name: parsed.slice(0, at), version: Number(parsed.slice(at + 1)) };
}

// --- Tools ------------------------------------------------------------------------------------------

/** A gateway target: one connected system (`tms`, `slack`, `mail`). No `_`, because `___` separates it. */
export const ToolTargetSchema = z
  .string()
  .regex(/^[a-z][a-z0-9]{0,23}$/, 'expected lower-case letters and digits')
  .brand<'ToolTarget'>();
export type ToolTarget = z.infer<typeof ToolTargetSchema>;

/** A tool's name inside its target (`postCharge`). */
export const ToolNameSchema = z.string().regex(/^[a-z][A-Za-z0-9]{0,47}$/, 'expected camelCase');
export type ToolName = z.infer<typeof ToolNameSchema>;

/** Separator between target and tool in the name the gateway exposes over MCP. */
export const MCP_NAME_SEPARATOR = '___';

/**
 * The name of a tool as the gateway lists it and as policies name it: `<target>___<tool>`
 * (`tms___postCharge`). This is the only tool identifier used in specs, run contexts, policies and events.
 */
export const McpToolNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9]{0,23}___[a-z][A-Za-z0-9]{0,47}$/, 'expected "<target>___<tool>"')
  .brand<'McpToolName'>();
export type McpToolName = z.infer<typeof McpToolNameSchema>;

export function mcpToolName(target: string, tool: string): McpToolName {
  return McpToolNameSchema.parse(`${target}${MCP_NAME_SEPARATOR}${tool}`);
}

export function splitMcpToolName(name: McpToolName): { target: ToolTarget; tool: ToolName } {
  const at = name.indexOf(MCP_NAME_SEPARATOR);
  return {
    target: ToolTargetSchema.parse(name.slice(0, at)),
    tool: ToolNameSchema.parse(name.slice(at + MCP_NAME_SEPARATOR.length)),
  };
}

// --- Idempotency keys -------------------------------------------------------------------------------

/**
 * The key under which a side effect is reserved in the ledger. Always derived by the platform
 * (`libs/core`), never chosen by a model. Every form is a short readable prefix and a SHA-256 in hex, so a
 * key always fits what a target accepts for its key argument (`DERIVED_KEY_PATTERN`):
 * - step scope: `step:<stepId>:<sha256 of tenant, environment, run, step and item>`;
 * - business scope: `biz:<sha256 of the declared business fields>`, which also stops a second run of the
 *   same business event;
 * - a low-risk write made by an agent: `agent:<sha256 of run, step, tool and input>`;
 * - compensation: `comp:<key of the write being undone>`.
 */
export const IdempotencyKeySchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9:_.-]+$/, 'expected letters, digits and ":", "_", ".", "-"');
export type IdempotencyKey = z.infer<typeof IdempotencyKeySchema>;

/**
 * What every key the platform derives matches. Narrower than `IdempotencyKeySchema`: the sandbox TMS, like
 * most targets, accepts at most 128 characters of this alphabet in `clientRef` and `idempotencyKey`.
 */
export const DERIVED_KEY_PATTERN = /^[A-Za-z0-9._~:-]{1,128}$/;
export const DERIVED_KEY_MAX_LENGTH = 128;

// --- Environments -----------------------------------------------------------------------------------

/** A tenant's environments. Each has its own gateway, policy engine, context graph and state machines. */
export const ENVIRONMENTS = ['test', 'prod'] as const;
export const EnvironmentSchema = z.enum(ENVIRONMENTS);
export type Environment = z.infer<typeof EnvironmentSchema>;

// --- Lanes ------------------------------------------------------------------------------------------

/**
 * The three caller lanes of a gateway (TD-08). Each is an OAuth client of the tenant's lane user pool; the
 * lane reaches the policy engine as the `scope` tag of the principal, so policies can state different limits
 * per lane.
 * - `agent`: the agent host, during an agent session. Reads and the low-risk writes policy names.
 * - `step`: the step executor, for a deterministic step without an approval.
 * - `approved`: the step executor, for a call that carries a valid approval token. The interceptor refuses
 *   this lane without one.
 */
export const LANES = ['agent', 'step', 'approved'] as const;
export const LaneSchema = z.enum(LANES);
export type Lane = z.infer<typeof LaneSchema>;

/** The scope name that marks each lane. Policies match it with `principal.getTag("scope") like "*lane.step*"`. */
export const LANE_SCOPES = {
  agent: 'lane.agent',
  step: 'lane.step',
  approved: 'lane.approved',
} as const satisfies Record<Lane, string>;

/** Identifier of the OAuth resource server that defines the lane scopes in a tenant's lane user pool. */
export const GATEWAY_RESOURCE_SERVER_ID = 'bosun-gateway';

/**
 * The scope to request in the client-credentials grant, and the value found in the token's `scope` claim:
 * `bosun-gateway/lane.step`. Cognito prefixes a custom scope with its resource server.
 */
export function laneOAuthScope(lane: Lane): string {
  return `${GATEWAY_RESOURCE_SERVER_ID}/${LANE_SCOPES[lane]}`;
}

/** Reads the lane from a token's space-separated `scope` claim. Exactly one lane scope must be present. */
export function laneFromScopeClaim(scope: string): Lane {
  const granted = new Set(scope.split(' '));
  const lanes = LANES.filter((lane) => granted.has(laneOAuthScope(lane)) || granted.has(LANE_SCOPES[lane]));
  const [lane, ...others] = lanes;
  if (lane === undefined || others.length > 0) {
    throw new PlatformError('forbidden', 'The token must carry exactly one lane scope.');
  }
  return lane;
}

// --- Models -----------------------------------------------------------------------------------------

/**
 * The two model roles. Code and specs name a role; the model id behind it comes from the stage config and is
 * resolved into the release bundle at compile time. No model id appears anywhere else.
 * - `extract`: extraction, classification and other single structured calls.
 * - `agent`: agent reasoning with tools, drafting, judging.
 */
export const MODEL_ROLES = ['extract', 'agent'] as const;
export const ModelRoleSchema = z.enum(MODEL_ROLES);
export type ModelRole = z.infer<typeof ModelRoleSchema>;

// --- Fixed tenants ----------------------------------------------------------------------------------

/** The tenants of the Phase A cell: two demo companies and the internal pack studio. */
export const DEMO_TENANTS = [
  { id: TenantIdSchema.parse('hanse'), name: 'Hanse Freight' },
  { id: TenantIdSchema.parse('northwind'), name: 'Northwind' },
  { id: TenantIdSchema.parse('studio'), name: 'Pack studio' },
] as const;

/** The internal tenant that owns the pack studio: its recorded calls feed policy drafting and replay. */
export const STUDIO_TENANT_ID: TenantId = TenantIdSchema.parse('studio');
