import {
  ApprovalIdSchema,
  ConnectionIdSchema,
  MembershipSchema,
  OperatorRequestIdSchema,
  PolicyIdSchema,
  RunIdSchema,
  TenantSchema,
  UserIdSchema,
} from '@bosun/contracts';

/**
 * Fixture data for the preview (D-015): the demo's fictional company, Hanse Freight. Every record is built
 * through the contracts' schemas, so a fixture that drifts from the API's shape fails to load.
 *
 * Nothing here is a model, a platform or evidence of anything: it is test data for looking at screens.
 */

/** A syntactically valid ULID from a small number, so ids stay readable in the fixtures. */
const ulid = (n: number) => `01JF5${String(n).padStart(21, '0')}`;

export const runId = (n: number) => RunIdSchema.parse(`run_${ulid(n)}`);
export const approvalId = (n: number) => ApprovalIdSchema.parse(`apr_${ulid(n)}`);
export const policyId = (n: number) => PolicyIdSchema.parse(`pol_${ulid(n)}`);
export const connectionId = (n: number) => ConnectionIdSchema.parse(`con_${ulid(n)}`);
export const operatorRequestId = (n: number) => OperatorRequestIdSchema.parse(`opr_${ulid(n)}`);

/** A 64-character hex string that is visibly a fixture. */
export const hash = (seed: string) => {
  const hex = [...seed].map((char) => char.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  return `${hex}${'0'.repeat(64)}`.slice(0, 64);
};

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export const iso = (ms: number) => new Date(ms).toISOString();

const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** People, as the identity provider names them: an opaque subject id. The API returns ids, not names. */
export const USERS = {
  carla: UserIdSchema.parse('7c9e6679-7425-40de-944b-e07fc1f90ae7'),
  ben: UserIdSchema.parse('3f2b1c9a-5d44-4e0b-9c1e-2a6f0b7d8e15'),
  sam: UserIdSchema.parse('a1d0c6e8-3f0b-4d0c-8c49-b6c1b1c1d2e3'),
};

/** What `resolveUsers` answers for the ids above. */
export const DISPLAY_NAMES: Readonly<Record<string, string>> = {
  [USERS.carla]: 'Carla Jensen',
  [USERS.ben]: 'Ben Larsen',
  [USERS.sam]: 'Sam Whitaker',
};

export const SHIPMENT = 'HF-SEA-10023';
export const CONTAINERS = ['BXFU8775537', 'BXFU9651438', 'BXFU9066937'] as const;
export const FEE_MINOR = 18_000;
export const RUN_LIMIT_MINOR = 50_000;

/**
 * The model behind each role in the fixtures, as a compiled bundle and a run event would name it. Drafting
 * calls (workflow, custom policy, ontology increment, improvements) answer with the `agent` role's model.
 */
export const MODELS = {
  extract: 'us.anthropic.claude-haiku-5-5',
  agent: 'us.anthropic.claude-sonnet-5-5',
} as const;

export const TMS_CONNECTION = connectionId(1);

export function tenant(now: number) {
  return TenantSchema.parse({
    tenantId: 'hanse',
    name: 'Hanse Freight',
    status: 'active',
    pack: { name: 'freight-forwarding', version: 1 },
    createdAt: iso(now - 2 * DAY),
  });
}

/** The signed-in person of the preview: Carla, operations lead, who may approve up to €1,000. */
export const membership = MembershipSchema.parse({
  tenantId: 'hanse',
  userId: USERS.carla,
  email: 'carla@hanse-freight.example',
  displayName: 'Carla Jensen',
  roles: ['expert', 'operator', 'ops-approver'],
  attributes: { approvalLimitMinor: 100_000 },
  persona: 'ops-lead',
});
