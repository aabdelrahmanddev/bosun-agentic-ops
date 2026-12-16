import {
  type Action,
  type ApprovalDecision,
  ApprovalDecisionSchema,
  type ApprovalId,
  ApprovalIdSchema,
  type ApprovalRequest,
  type ApprovalRequestMessage,
  ApprovalRequestMessageSchema,
  ApprovalRequestSchema,
  type ApprovalRouting,
  type ApprovalTokenClaims,
  ApprovalTokenClaimsSchema,
  type ApprovalVerdict,
  canTransitionApproval,
  type Environment,
  type JsonObject,
  type Membership,
  type Money,
  PlatformError,
  type RunId,
  type Sha256Hex,
  type StepId,
  type TenantId,
  TOKEN_TYPES,
  type ToolDescriptor,
  type UserId,
} from '@bosun/contracts';
import { actionHash, gateActionHash, monetaryAmount } from './action.ts';
import { parseIsoDurationSeconds } from './duration.ts';
import { hashJson, toBase64Url } from './hashing.ts';
import { formatMoney } from './money.ts';
import { type Clock, epochSeconds, isoNow, type RandomBytes, type Signer, type Verifier } from './ports.ts';
import { openEnvelope, signClaims } from './signed-token.ts';

/**
 * Human approvals (§6.9, TD-15): building a request from a denied call, the request's state machine, who may
 * decide, and the token that carries an approving decision to the enforcement point.
 *
 * The token is bound to the hash of the exact action, to the tenant, environment, run and step, and to a
 * nonce that is burned on first use. A change to any field of the action gives another hash, so an approval
 * cannot be spent on a different call. Verification never throws: every failure is a typed denial.
 */

// --- Requests ---------------------------------------------------------------------------------------

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * The id of the approval request for one denied call or one gate. It is derived, not random, so that a
 * repeated delivery of the approval task opens the same request and not a second one (§6.3: approvals are
 * exactly-once through a conditional write on the request).
 */
export function deriveApprovalId(subject: {
  tenantId: TenantId;
  environment: Environment;
  runId: RunId;
  stepId: StepId;
  itemKey?: string;
  actionHash: Sha256Hex;
}): ApprovalId {
  const { tenantId, environment, runId, stepId, itemKey } = subject;
  const digest = hashJson({
    tenantId,
    environment,
    runId,
    stepId,
    itemKey: itemKey ?? null,
    hash: subject.actionHash,
  });
  // 26 Crockford base32 characters carry 130 bits; they are taken from the top of the digest.
  let bits = BigInt(`0x${digest.slice(0, 34)}`) >> 6n;
  let text = '';
  for (let position = 0; position < 26; position += 1) {
    text = CROCKFORD.charAt(Number(bits & 31n)) + text;
    bits >>= 5n;
  }
  return ApprovalIdSchema.parse(`apr_${text}`);
}

interface RequestBase {
  tenantId: TenantId;
  environment: Environment;
  runId: RunId;
  stepId: StepId;
  /** The element of a `foreach` the request is for. */
  itemKey?: string;
  /** From the step's `onDeny`, or the `approval` step. */
  routing: ApprovalRouting;
  /** Why a person is needed: the denial, or the workflow rule. */
  reason: string;
  /** One line for the inbox. A default is written from the tool and the amount. */
  summary?: string;
  /** Object keys of the evidence shown to the approver. */
  evidenceRefs?: readonly string[];
  /** Who or what started the run. May not approve. */
  requestedBy: string;
  /** Who authored the workflow version. May not approve. */
  authoredBy: UserId;
}

function openRequest(
  clock: Clock,
  base: RequestBase,
  rest: Pick<ApprovalRequest, 'origin' | 'actionHash' | 'summary'> &
    Partial<Pick<ApprovalRequest, 'action' | 'actionRef' | 'amount'>>,
): ApprovalRequest {
  const created = clock.now();
  const expires = new Date(created.getTime() + parseIsoDurationSeconds(base.routing.expires) * 1000);
  return ApprovalRequestSchema.parse({
    approvalId: deriveApprovalId({
      tenantId: base.tenantId,
      environment: base.environment,
      runId: base.runId,
      stepId: base.stepId,
      ...(base.itemKey === undefined ? {} : { itemKey: base.itemKey }),
      actionHash: rest.actionHash,
    }),
    tenantId: base.tenantId,
    environment: base.environment,
    runId: base.runId,
    stepId: base.stepId,
    ...(base.itemKey === undefined ? {} : { itemKey: base.itemKey }),
    ...rest,
    reason: base.reason,
    evidenceRefs: [...(base.evidenceRefs ?? [])],
    requiredRole: base.routing.role,
    ...(base.routing.limitAttr === undefined ? {} : { limitAttr: base.routing.limitAttr }),
    ...(base.routing.escalateTo === undefined ? {} : { escalateTo: base.routing.escalateTo }),
    state: 'pending',
    requestedBy: base.requestedBy,
    authoredBy: base.authoredBy,
    createdAt: created.toISOString(),
    expiresAt: expires.toISOString(),
  });
}

/** The request for a call that policy denied on a step whose `onDeny` asks for an approval. */
export function buildDenialApprovalRequest(
  clock: Clock,
  denied: RequestBase & {
    /** The exact call that was denied. The approval binds to its hash. */
    action: Action;
    /** Object key of the canonical action in the tenant's bucket. */
    actionRef: string;
    tool: ToolDescriptor;
  },
): ApprovalRequest {
  const amount: Money | undefined = monetaryAmount(denied.tool, denied.action.input);
  const summary =
    denied.summary ??
    (amount === undefined
      ? `Call ${denied.action.tool}`
      : `Call ${denied.action.tool} for ${formatMoney(amount)}`);
  return openRequest(clock, denied, {
    origin: 'policy_denial',
    action: denied.action,
    actionRef: denied.actionRef,
    actionHash: actionHash(denied.action),
    summary,
    ...(amount === undefined ? {} : { amount }),
  });
}

/** The request of an explicit `approval` step. There is no tool call, so no token follows the decision. */
export function buildGateApprovalRequest(
  clock: Clock,
  gate: RequestBase & {
    /** The step's resolved input: what the approver is shown and what the decision is bound to. */
    input: JsonObject;
    amount?: Money;
  },
): ApprovalRequest {
  const { tenantId, environment, runId, stepId, input } = gate;
  return openRequest(clock, gate, {
    origin: 'gate',
    actionHash: gateActionHash({ tenantId, environment, runId, stepId, input }),
    summary: gate.summary ?? `Approval for step ${stepId}`,
    ...(gate.amount === undefined ? {} : { amount: gate.amount }),
  });
}

/** What the executor puts on the approval queue: references and hashes, never the action itself. */
export function toApprovalRequestMessage(
  request: ApprovalRequest,
  taskToken: string,
): ApprovalRequestMessage {
  const { state: _state, createdAt: _createdAt, action: _action, ...rest } = request;
  return ApprovalRequestMessageSchema.parse({ ...rest, taskToken });
}

// --- Who may decide ---------------------------------------------------------------------------------

export type ApproverIneligibility =
  | 'wrong_tenant'
  /** The request is already decided or expired. */
  | 'not_open'
  /** The current role's time has run out; the request must be escalated or expired first. */
  | 'expired'
  | 'missing_role'
  /** The approver started the run. */
  | 'is_requester'
  /** The approver authored the workflow version. */
  | 'is_author'
  /** The request names a limit attribute and the approver's membership does not carry it as a whole number. */
  | 'no_limit'
  /** The amount is above the approver's limit. */
  | 'limit_too_low';

export type ApproverEligibility =
  { readonly eligible: true } | { readonly eligible: false; readonly reason: ApproverIneligibility };

const ineligible = (reason: ApproverIneligibility): ApproverEligibility => ({ eligible: false, reason });

/**
 * Whether a member may decide a request now: the required role, a monetary limit at least as high as the
 * amount, and separation of duties (neither the person who started the run nor the author of the workflow
 * version). No platform role is exempt; an owner without the approver role cannot approve.
 *
 * The control plane's approval policy takes the same decision; this is its pure form, used for the inbox
 * hint and as a second check before a decision is recorded.
 */
export function checkApproverEligibility(
  request: ApprovalRequest,
  approver: Pick<Membership, 'tenantId' | 'userId' | 'roles' | 'attributes'>,
  now: Date,
): ApproverEligibility {
  if (approver.tenantId !== request.tenantId) return ineligible('wrong_tenant');
  if (request.state !== 'pending' && request.state !== 'escalated') return ineligible('not_open');
  if (now.getTime() >= Date.parse(request.expiresAt)) return ineligible('expired');
  if (!approver.roles.includes(request.requiredRole)) return ineligible('missing_role');
  if (approver.userId === request.requestedBy) return ineligible('is_requester');
  if (approver.userId === request.authoredBy) return ineligible('is_author');
  if (request.limitAttr !== undefined && request.amount !== undefined) {
    const limit = Object.hasOwn(approver.attributes, request.limitAttr)
      ? approver.attributes[request.limitAttr]
      : undefined;
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit)) return ineligible('no_limit');
    if (request.amount.amountMinor > limit) return ineligible('limit_too_low');
  }
  return { eligible: true };
}

// --- State machine ----------------------------------------------------------------------------------

export type DecisionResult =
  | { readonly ok: true; readonly request: ApprovalRequest; readonly decision: ApprovalDecision }
  | { readonly ok: false; readonly reason: ApproverIneligibility };

/**
 * Applies a person's verdict. The caller stores the returned request with a write conditional on the state
 * it read, so two decisions cannot both win.
 */
export function decideApproval(
  clock: Clock,
  request: ApprovalRequest,
  approver: Pick<Membership, 'tenantId' | 'userId' | 'roles' | 'attributes'>,
  verdict: ApprovalVerdict,
  reason: string,
): DecisionResult {
  const eligibility = checkApproverEligibility(request, approver, clock.now());
  if (!eligibility.eligible) return { ok: false, reason: eligibility.reason };
  const state = verdict === 'approve' ? 'approved' : 'rejected';
  if (!canTransitionApproval(request.state, state)) return { ok: false, reason: 'not_open' };
  return {
    ok: true,
    request: { ...request, state },
    decision: ApprovalDecisionSchema.parse({
      approvalId: request.approvalId,
      verdict,
      decidedBy: approver.userId,
      reason,
      decidedAt: isoNow(clock),
    }),
  };
}

export type ExpiryResult =
  /** Not due, or already final. */
  | { readonly changed: false; readonly request: ApprovalRequest }
  /** Moved to the escalation role, with the same time again, or ended. */
  | { readonly changed: true; readonly request: ApprovalRequest; readonly outcome: 'escalated' | 'expired' };

/**
 * Applies the passing of a request's expiry: a pending request with an escalation role moves to that role
 * for as long as the first role had; otherwise the request expires.
 */
export function expireApproval(clock: Clock, request: ApprovalRequest): ExpiryResult {
  const open = request.state === 'pending' || request.state === 'escalated';
  const expiresAt = Date.parse(request.expiresAt);
  if (!open || clock.now().getTime() < expiresAt) return { changed: false, request };

  if (
    request.state === 'pending' &&
    request.escalateTo !== undefined &&
    canTransitionApproval('pending', 'escalated')
  ) {
    const stage = expiresAt - Date.parse(request.createdAt);
    return {
      changed: true,
      outcome: 'escalated',
      request: {
        ...request,
        state: 'escalated',
        requiredRole: request.escalateTo,
        expiresAt: new Date(expiresAt + stage).toISOString(),
      },
    };
  }
  if (!canTransitionApproval(request.state, 'expired')) return { changed: false, request };
  return { changed: true, outcome: 'expired', request: { ...request, state: 'expired' } };
}

// --- Tokens -----------------------------------------------------------------------------------------

/** How long an approval token is valid: long enough for the step's retries, short enough not to linger. */
export const APPROVAL_TOKEN_TTL_SECONDS = 3600;

/** The nonce record outlives the token by this much, so a token cannot outlast the memory of its use. */
const NONCE_RETENTION_MARGIN_SECONDS = 86_400;

/** Marks approval-token nonces as used. In production, a conditional put in the tenant's ledger table. */
export interface NonceStore {
  /**
   * Burns a nonce for one use. True when the nonce was unused, or was already burned for the same `usedFor`
   * (the same call delivered again). False when it was burned for anything else.
   */
  burn(use: {
    readonly tenantId: TenantId;
    readonly environment: Environment;
    readonly nonce: string;
    /** What the token is being spent on: the idempotency key of the approved call. */
    readonly usedFor: string;
    readonly expiresAt: number;
  }): Promise<boolean>;
}

/** Mints the token for an approving decision on a denied call. */
export async function mintApprovalToken(
  signer: Signer,
  clock: Clock,
  random: RandomBytes,
  grant: {
    /** The cell's issuer name. */
    issuer: string;
    /** The request, after the approving decision was recorded. */
    request: ApprovalRequest;
    approver: UserId;
    ttlSeconds?: number;
    signal?: AbortSignal;
  },
): Promise<{ token: string; claims: ApprovalTokenClaims }> {
  const { request } = grant;
  if (request.state !== 'approved' || request.origin !== 'policy_denial') {
    throw new PlatformError('conflict', 'A token is minted only for an approved request for a denied call.');
  }
  const ttlSeconds = grant.ttlSeconds ?? APPROVAL_TOKEN_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new PlatformError('validation', 'An approval token needs a positive lifetime in whole seconds.');
  }
  const iat = epochSeconds(clock);
  const claims = ApprovalTokenClaimsSchema.parse({
    typ: TOKEN_TYPES.approval,
    iss: grant.issuer,
    tid: request.tenantId,
    env: request.environment,
    run: request.runId,
    step: request.stepId,
    aid: request.approvalId,
    ah: request.actionHash,
    apr: grant.approver,
    nonce: toBase64Url(random.bytes(16)),
    iat,
    exp: iat + ttlSeconds,
  });
  return { token: await signClaims(signer, claims, grant.signal), claims };
}

export type ApprovalTokenDenial =
  | 'missing'
  | 'malformed'
  | 'bad_signature'
  | 'verifier_error'
  /** A token of another kind, for example a run context presented as an approval. */
  | 'wrong_type'
  | 'invalid_claims'
  | 'wrong_issuer'
  | 'wrong_tenant'
  | 'wrong_environment'
  | 'wrong_run'
  | 'wrong_step'
  /** The token approves a different action than the one about to be let through. */
  | 'action_mismatch'
  | 'not_yet_valid'
  | 'expired'
  /** The nonce was already spent on another call. */
  | 'already_used'
  /** The nonce could not be burned. Without that the token could be used twice, so it is refused. */
  | 'nonce_store_error'
  | 'internal_error';

export type ApprovalTokenVerification =
  | { readonly ok: true; readonly claims: ApprovalTokenClaims }
  | { readonly ok: false; readonly reason: ApprovalTokenDenial };

export interface ApprovalTokenExpectation {
  readonly issuer: string;
  /** The tenant and environment the deployer set on the interceptor. */
  readonly tenantId: TenantId;
  readonly environment: Environment;
  /** From the verified run context of the same request. */
  readonly runId: RunId;
  readonly stepId: StepId;
  /** Hash of the action the interceptor is about to let through, computed by the interceptor itself. */
  readonly actionHash: Sha256Hex;
  /** The idempotency key of that action: what the nonce is burned for. */
  readonly usedFor: string;
  readonly clockSkewSeconds?: number;
}

const refuse = (reason: ApprovalTokenDenial): ApprovalTokenVerification => ({ ok: false, reason });

/**
 * Verifies an approval token for one call and burns its nonce. The nonce is burned last, after every other
 * check has passed, so presenting a token for the wrong action does not use it up.
 */
export async function verifyApprovalToken(
  verifier: Verifier,
  clock: Clock,
  nonces: NonceStore,
  token: string | undefined,
  expected: ApprovalTokenExpectation,
  signal?: AbortSignal,
): Promise<ApprovalTokenVerification> {
  try {
    if (token === undefined || token === '') return refuse('missing');
    const opened = await openEnvelope(verifier, token, signal);
    if (!opened.ok) return refuse(opened.reason);
    if (opened.claims.typ !== TOKEN_TYPES.approval) return refuse('wrong_type');
    const parsed = ApprovalTokenClaimsSchema.safeParse(opened.claims);
    if (!parsed.success) return refuse('invalid_claims');
    const claims = parsed.data;

    if (claims.iss !== expected.issuer) return refuse('wrong_issuer');
    if (claims.tid !== expected.tenantId) return refuse('wrong_tenant');
    if (claims.env !== expected.environment) return refuse('wrong_environment');
    if (claims.run !== expected.runId) return refuse('wrong_run');
    if (claims.step !== expected.stepId) return refuse('wrong_step');
    if (claims.ah !== expected.actionHash) return refuse('action_mismatch');

    const now = epochSeconds(clock);
    if (claims.iat > now + (expected.clockSkewSeconds ?? 0)) return refuse('not_yet_valid');
    if (claims.exp <= now) return refuse('expired');

    let burned: boolean;
    try {
      burned = await nonces.burn({
        tenantId: claims.tid,
        environment: claims.env,
        nonce: claims.nonce,
        usedFor: expected.usedFor,
        expiresAt: claims.exp + NONCE_RETENTION_MARGIN_SECONDS,
      });
    } catch {
      return refuse('nonce_store_error');
    }
    return burned === true ? { ok: true, claims } : refuse('already_used');
  } catch {
    return refuse('internal_error');
  }
}
