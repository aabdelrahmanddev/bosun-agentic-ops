import {
  type Action,
  type ApprovalRequest,
  type Membership,
  MembershipSchema,
  StepIdSchema,
} from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import {
  APPROVAL_TOKEN_TTL_SECONDS,
  type ApprovalTokenExpectation,
  actionHash,
  authorizeCall,
  buildAction,
  buildDenialApprovalRequest,
  buildGateApprovalRequest,
  buildRunContextInput,
  checkApproverEligibility,
  decideApproval,
  deriveApprovalId,
  deriveIdempotencyKey,
  expireApproval,
  fromBase64Url,
  mintApprovalToken,
  openEnvelope,
  type RunContextExpectation,
  type RunContextInput,
  signClaims,
  signRunContext,
  toApprovalRequestMessage,
  toBase64Url,
  utf8Bytes,
  utf8Text,
  verifyApprovalToken,
  verifyRunContext,
} from '../src/index.ts';
import { CountingBytes, FakeClock, FakeKeys, MemoryNonceStore, T0 } from './support/fakes.ts';
import {
  ANNA,
  BEN,
  CARLA,
  CONNECTION_ID,
  compiledBundle,
  ISSUER,
  OTHER_RUN_ID,
  OTHER_TENANT,
  POST_FEES,
  RUN_ID,
  TENANT,
  tool,
} from './support/fixtures.ts';

const postCharge = tool('tms___postCharge');
const chargeInput = {
  reference: 'HF-SEA-10023',
  containerNo: 'MSKU1234565',
  chargeType: 'REWEIGH_FEE',
  amountMinor: 60000,
  currency: 'EUR',
};

function deniedAction(input: Record<string, string | number> = chargeInput): Action {
  const idempotencyKey = deriveIdempotencyKey({
    tenantId: TENANT,
    environment: 'test',
    runId: RUN_ID,
    stepId: POST_FEES,
    business: {
      tool: postCharge.mcpName,
      fields: ['reference', 'containerNo', 'chargeType'],
      input: chargeInput,
    },
  });
  return buildAction({
    tenantId: TENANT,
    environment: 'test',
    tool: postCharge,
    input,
    idempotencyKey,
    connectionId: CONNECTION_ID,
  });
}

const member = (
  userId: string,
  roles: string[],
  attributes: Record<string, string | number | boolean> = {},
): Membership =>
  MembershipSchema.parse({
    tenantId: TENANT,
    userId,
    email: `${userId}@example.com`,
    displayName: userId,
    roles,
    attributes,
  });

function pendingRequest(
  clock: FakeClock,
  overrides: Partial<Parameters<typeof buildDenialApprovalRequest>[1]> = {},
): ApprovalRequest {
  return buildDenialApprovalRequest(clock, {
    tenantId: TENANT,
    environment: 'test',
    runId: RUN_ID,
    stepId: POST_FEES,
    itemKey: 'MSKU1234565',
    routing: {
      role: 'ops-approver',
      limitAttr: 'approvalLimitMinor',
      expires: 'PT4H',
      escalateTo: 'finance-approver',
    },
    reason: 'The run total would pass the limit for fees without approval.',
    evidenceRefs: ['hanse/test/evidence/weighing-1.json'],
    requestedBy: 'hook_manifest',
    authoredBy: ANNA,
    action: deniedAction(),
    actionRef: 'hanse/test/actions/a1.json',
    tool: postCharge,
    ...overrides,
  });
}

/** Re-encodes a token's claims after a change, keeping the signature: what a forger without the key can do. */
function tamper(token: string, change: (claims: Record<string, unknown>) => void): string {
  const [payload, kid, sig] = token.split('.');
  const claims: Record<string, unknown> = JSON.parse(utf8Text(fromBase64Url(payload ?? '')));
  change(claims);
  return `${toBase64Url(utf8Bytes(JSON.stringify(claims)))}.${kid}.${sig}`;
}

describe('signed envelope', () => {
  const keys = new FakeKeys();
  const signer = keys.signer('alias/bosun-dev-tokens');

  it('opens what was signed, and only after the signature verified', async () => {
    const token = await signClaims(signer, { typ: 'x', b: 2, a: 1 });
    expect(token.split('.')).toHaveLength(3);
    expect(await openEnvelope(keys, token)).toEqual({ ok: true, claims: { a: 1, b: 2, typ: 'x' } });
  });

  it.each([
    ['', 'malformed'],
    ['only.two', 'malformed'],
    ['a.b.c.d', 'malformed'],
    ['not base64!.kid.sig', 'malformed'],
  ])('denies the malformed token %j', async (token, reason) => {
    expect(await openEnvelope(keys, token)).toEqual({ ok: false, reason });
  });

  it('denies a changed payload, a foreign key, an unknown key and a payload that is not an object', async () => {
    const token = await signClaims(signer, { typ: 'x', amount: 1 });
    expect(
      await openEnvelope(
        keys,
        tamper(token, (claims) => {
          claims.amount = 2;
        }),
      ),
    ).toEqual({ ok: false, reason: 'bad_signature' });
    const foreign = await signClaims(keys.foreignSigner('alias/bosun-dev-tokens'), { typ: 'x' });
    expect(await openEnvelope(keys, foreign)).toEqual({ ok: false, reason: 'bad_signature' });
    const unknownKey = await signClaims(new FakeKeys().signer('alias/another-cell'), { typ: 'x' });
    expect(await openEnvelope(keys, unknownKey)).toEqual({ ok: false, reason: 'bad_signature' });
    const payload = toBase64Url(utf8Bytes('[1,2]'));
    const signature = toBase64Url(await signer.sign(utf8Bytes(payload)));
    expect(await openEnvelope(keys, `${payload}.${signer.keyId}.${signature}`)).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('treats a verifier that fails, or answers anything but true, as a denial', async () => {
    const token = await signClaims(signer, { typ: 'x' });
    const failing = new FakeKeys();
    failing.signer('alias/bosun-dev-tokens');
    failing.failure = new Error('KMS is throttling');
    expect(await openEnvelope(failing, token)).toEqual({ ok: false, reason: 'verifier_error' });
    const sloppy = { verify: () => Promise.resolve(JSON.parse('"yes"')) };
    expect(await openEnvelope(sloppy, token)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('refuses to sign what JSON cannot carry', async () => {
    await expect(signClaims(signer, { when: new Date(0) })).rejects.toThrow();
    await expect(signClaims(signer, { amount: Number.NaN })).rejects.toThrow();
  });
});

describe('approval requests', () => {
  it('derives the request id from what is asked, so a repeated delivery opens the same request', () => {
    const subject = {
      tenantId: TENANT,
      environment: 'test',
      runId: RUN_ID,
      stepId: POST_FEES,
      itemKey: 'a',
      actionHash: actionHash(deniedAction()),
    } as const;
    const id = deriveApprovalId(subject);
    expect(id).toMatch(/^apr_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(deriveApprovalId({ ...subject })).toBe(id);
    expect(deriveApprovalId({ ...subject, itemKey: 'b' })).not.toBe(id);
    expect(deriveApprovalId({ ...subject, runId: OTHER_RUN_ID })).not.toBe(id);
    expect(deriveApprovalId({ ...subject, actionHash: 'f'.repeat(64) })).not.toBe(id);
  });

  it('builds the request for a denied call, bound to the hash of the exact action', () => {
    const clock = new FakeClock();
    const request = pendingRequest(clock);
    expect(request).toMatchObject({
      tenantId: TENANT,
      origin: 'policy_denial',
      state: 'pending',
      actionHash: actionHash(deniedAction()),
      amount: { amountMinor: 60000, currency: 'EUR' },
      summary: 'Call tms___postCharge for 600.00 EUR',
      requiredRole: 'ops-approver',
      limitAttr: 'approvalLimitMinor',
      escalateTo: 'finance-approver',
      createdAt: T0,
      expiresAt: '2026-12-13T14:15:00.000Z',
      requestedBy: 'hook_manifest',
    });
    expect(pendingRequest(clock).approvalId).toBe(request.approvalId);
  });

  it('builds the request of an approval gate, bound to the input shown', () => {
    const clock = new FakeClock();
    const gate = (input: Record<string, number>) =>
      buildGateApprovalRequest(clock, {
        tenantId: TENANT,
        environment: 'test',
        runId: RUN_ID,
        stepId: POST_FEES,
        routing: { role: 'ops-approver', expires: 'PT30M' },
        reason: 'The workflow asks for a release.',
        requestedBy: 'hook_manifest',
        authoredBy: ANNA,
        input,
      });
    const request = gate({ totalFeeMinor: 36000 });
    expect(request).toMatchObject({
      origin: 'gate',
      state: 'pending',
      expiresAt: '2026-12-13T10:45:00.000Z',
    });
    expect(request).not.toHaveProperty('action');
    expect(gate({ totalFeeMinor: 36001 }).actionHash).not.toBe(request.actionHash);
  });

  it('puts references on the queue, never the action', () => {
    const message = toApprovalRequestMessage(pendingRequest(new FakeClock()), 'task-token-1');
    expect(message.taskToken).toBe('task-token-1');
    expect(message.actionRef).toBe('hanse/test/actions/a1.json');
    expect(message).not.toHaveProperty('action');
    expect(message).not.toHaveProperty('state');
    expect(JSON.stringify(message)).not.toContain('HF-SEA-10023');
  });
});

describe('who may approve', () => {
  const clock = new FakeClock();
  const request = pendingRequest(clock);
  const now = clock.now();

  it('accepts a member with the role and a limit that covers the amount', () => {
    expect(
      checkApproverEligibility(request, member(BEN, ['ops-approver'], { approvalLimitMinor: 60000 }), now),
    ).toEqual({ eligible: true });
  });

  it.each([
    [
      'wrong_tenant',
      { ...member(BEN, ['ops-approver'], { approvalLimitMinor: 100000 }), tenantId: OTHER_TENANT },
    ],
    ['missing_role', member(BEN, ['operator', 'owner'], { approvalLimitMinor: 100000 })],
    ['is_requester', member('hook_manifest', ['ops-approver'], { approvalLimitMinor: 100000 })],
    ['is_author', member(ANNA, ['ops-approver'], { approvalLimitMinor: 100000 })],
    ['no_limit', member(BEN, ['ops-approver'])],
    ['no_limit', member(BEN, ['ops-approver'], { approvalLimitMinor: '100000' })],
    ['limit_too_low', member(BEN, ['ops-approver'], { approvalLimitMinor: 59999 })],
  ] as const)('refuses with %s', (reason, approver) => {
    expect(checkApproverEligibility(request, approver, now)).toEqual({ eligible: false, reason });
  });

  it('refuses once the request has expired or is no longer open', () => {
    const approver = member(BEN, ['ops-approver'], { approvalLimitMinor: 100000 });
    expect(checkApproverEligibility(request, approver, new Date(request.expiresAt))).toEqual({
      eligible: false,
      reason: 'expired',
    });
    expect(checkApproverEligibility({ ...request, state: 'approved' }, approver, now)).toEqual({
      eligible: false,
      reason: 'not_open',
    });
  });

  it('applies no limit to a request without an amount or without a limit attribute', () => {
    const { limitAttr: _limitAttr, ...withoutLimit } = request;
    expect(checkApproverEligibility(withoutLimit, member(BEN, ['ops-approver']), now)).toEqual({
      eligible: true,
    });
  });

  it('records a decision once, and refuses a second one', () => {
    const approver = member(BEN, ['ops-approver'], { approvalLimitMinor: 100000 });
    const approved = decideApproval(clock, request, approver, 'approve', 'Weighing slip checked.');
    expect(approved).toMatchObject({
      ok: true,
      request: { state: 'approved' },
      decision: { verdict: 'approve', decidedBy: BEN, decidedAt: T0 },
    });
    if (!approved.ok) throw new Error('not approved');
    expect(decideApproval(clock, approved.request, approver, 'reject', 'Changed my mind.')).toEqual({
      ok: false,
      reason: 'not_open',
    });
    expect(decideApproval(clock, request, approver, 'reject', 'No slip.')).toMatchObject({
      ok: true,
      request: { state: 'rejected' },
    });
    expect(decideApproval(clock, request, member(ANNA, ['ops-approver']), 'approve', 'Mine.')).toEqual({
      ok: false,
      reason: 'is_author',
    });
  });

  it('escalates on expiry to the escalation role for the same time again, then expires', () => {
    const fresh = new FakeClock();
    const pending = pendingRequest(fresh);
    expect(expireApproval(fresh, pending)).toEqual({ changed: false, request: pending });
    fresh.advanceSeconds(4 * 3600);
    const escalated = expireApproval(fresh, pending);
    expect(escalated).toMatchObject({
      changed: true,
      outcome: 'escalated',
      request: {
        state: 'escalated',
        requiredRole: 'finance-approver',
        expiresAt: '2026-12-13T18:15:00.000Z',
      },
    });
    // The first role can no longer decide; the escalation role can.
    expect(
      checkApproverEligibility(
        escalated.request,
        member(BEN, ['ops-approver'], { approvalLimitMinor: 100000 }),
        fresh.now(),
      ),
    ).toEqual({ eligible: false, reason: 'missing_role' });
    expect(
      checkApproverEligibility(
        escalated.request,
        member(CARLA, ['finance-approver'], { approvalLimitMinor: 100000 }),
        fresh.now(),
      ),
    ).toEqual({ eligible: true });
    expect(expireApproval(fresh, escalated.request).changed).toBe(false);
    fresh.advanceSeconds(4 * 3600);
    expect(expireApproval(fresh, escalated.request)).toMatchObject({
      changed: true,
      outcome: 'expired',
      request: { state: 'expired' },
    });

    const { escalateTo: _escalateTo, ...plain } = pending;
    expect(expireApproval(fresh, plain)).toMatchObject({ changed: true, outcome: 'expired' });
    expect(expireApproval(fresh, { ...pending, state: 'approved' }).changed).toBe(false);
  });
});

describe('approval tokens', () => {
  async function setup() {
    const keys = new FakeKeys();
    const signer = keys.signer('alias/bosun-dev-tokens');
    const clock = new FakeClock();
    const nonces = new MemoryNonceStore();
    const action = deniedAction();
    const decided = decideApproval(
      clock,
      pendingRequest(clock),
      member(BEN, ['ops-approver'], { approvalLimitMinor: 100000 }),
      'approve',
      'Checked.',
    );
    if (!decided.ok) throw new Error('not approved');
    const minted = await mintApprovalToken(signer, clock, new CountingBytes(), {
      issuer: ISSUER,
      request: decided.request,
      approver: BEN,
    });
    const expected: ApprovalTokenExpectation = {
      issuer: ISSUER,
      tenantId: TENANT,
      environment: 'test',
      runId: RUN_ID,
      stepId: POST_FEES,
      actionHash: actionHash(action),
      usedFor: action.idempotencyKey,
    };
    const verify = (token: string | undefined, overrides: Partial<ApprovalTokenExpectation> = {}) =>
      verifyApprovalToken(keys, clock, nonces, token, { ...expected, ...overrides });
    return { keys, signer, clock, nonces, action, request: decided.request, ...minted, expected, verify };
  }

  it('mints a token bound to the action, tenant, environment, run, step, approval and approver', async () => {
    const { claims, request, action, token, verify } = await setup();
    expect(claims).toMatchObject({
      typ: 'bosun.approval',
      iss: ISSUER,
      tid: TENANT,
      env: 'test',
      run: RUN_ID,
      step: POST_FEES,
      aid: request.approvalId,
      ah: actionHash(action),
      apr: BEN,
    });
    expect(claims.exp - claims.iat).toBe(APPROVAL_TOKEN_TTL_SECONDS);
    expect(claims.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(await verify(token)).toEqual({ ok: true, claims });
  });

  it('is invalid for an action that differs in any one input field', async () => {
    const { token, verify, action, nonces } = await setup();
    for (const field of Object.keys(chargeInput)) {
      const changed = deniedAction({ ...chargeInput, [field]: field === 'amountMinor' ? 60001 : 'changed' });
      expect(changed.idempotencyKey, field).toBe(action.idempotencyKey);
      expect(await verify(token, { actionHash: actionHash(changed) }), field).toEqual({
        ok: false,
        reason: 'action_mismatch',
      });
    }
    const otherConnection: Action = { ...action, environment: 'prod' };
    expect(await verify(token, { actionHash: actionHash(otherConnection) })).toEqual({
      ok: false,
      reason: 'action_mismatch',
    });
    // A token shown for the wrong action is not used up by the attempt.
    expect(nonces.size).toBe(0);
    expect((await verify(token)).ok).toBe(true);
  });

  it.each([
    ['wrong_issuer', { issuer: 'bosun-demo' }],
    ['wrong_tenant', { tenantId: OTHER_TENANT }],
    ['wrong_environment', { environment: 'prod' }],
    ['wrong_run', { runId: OTHER_RUN_ID }],
    ['wrong_step', { stepId: StepIdSchema.parse('correct-weight') }],
  ] as const)('denies with %s', async (reason, overrides) => {
    const { token, verify } = await setup();
    expect(await verify(token, overrides)).toEqual({ ok: false, reason });
  });

  it('is single use: a second call cannot spend it, the same call delivered again can', async () => {
    const { token, verify, action } = await setup();
    expect((await verify(token)).ok).toBe(true);
    expect((await verify(token, { usedFor: action.idempotencyKey })).ok).toBe(true);
    expect(await verify(token, { usedFor: 'biz:another-call' })).toEqual({
      ok: false,
      reason: 'already_used',
    });
  });

  it('expires, and is not valid before it was issued', async () => {
    const { token, verify, clock } = await setup();
    clock.advanceSeconds(-10);
    expect(await verify(token)).toEqual({ ok: false, reason: 'not_yet_valid' });
    expect((await verify(token, { clockSkewSeconds: 10 })).ok).toBe(true);
    clock.advanceSeconds(10 + APPROVAL_TOKEN_TTL_SECONDS - 1);
    expect((await verify(token)).ok).toBe(true);
    clock.advanceSeconds(1);
    expect(await verify(token)).toEqual({ ok: false, reason: 'expired' });
  });

  it('fails closed on every verifier and store error', async () => {
    const { token, verify, keys, nonces, signer, claims } = await setup();
    expect(await verify(undefined)).toEqual({ ok: false, reason: 'missing' });
    expect(await verify('')).toEqual({ ok: false, reason: 'missing' });
    expect(await verify('garbage')).toEqual({ ok: false, reason: 'malformed' });
    expect(
      await verify(
        tamper(token, (changed) => {
          changed.ah = 'f'.repeat(64);
        }),
      ),
    ).toEqual({ ok: false, reason: 'bad_signature' });
    expect(
      await verify(
        tamper(token, (changed) => {
          changed.exp = 9_999_999_999;
        }),
      ),
    ).toEqual({ ok: false, reason: 'bad_signature' });

    // A run context is not an approval, even with a valid signature.
    expect(await verify(await signClaims(signer, { ...claims, typ: 'bosun.run-context' }))).toEqual({
      ok: false,
      reason: 'wrong_type',
    });
    const { nonce: _nonce, ...incomplete } = claims;
    expect(await verify(await signClaims(signer, incomplete))).toEqual({
      ok: false,
      reason: 'invalid_claims',
    });
    expect(await verify(await signClaims(signer, { ...claims, extra: 1 }))).toEqual({
      ok: false,
      reason: 'invalid_claims',
    });

    nonces.failure = new Error('DynamoDB is not reachable');
    expect(await verify(token)).toEqual({ ok: false, reason: 'nonce_store_error' });
    nonces.failure = undefined;
    keys.failure = new Error('KMS is not reachable');
    expect(await verify(token)).toEqual({ ok: false, reason: 'verifier_error' });
    keys.failure = undefined;
    const lying = { burn: () => Promise.resolve(JSON.parse('1')) };
    expect(
      await verifyApprovalToken(keys, new FakeClock(), lying, token, {
        issuer: ISSUER,
        tenantId: TENANT,
        environment: 'test',
        runId: RUN_ID,
        stepId: POST_FEES,
        actionHash: claims.ah,
        usedFor: 'k',
      }),
    ).toEqual({ ok: false, reason: 'already_used' });
    const exploding = {
      now: () => {
        throw new Error('no clock');
      },
    };
    expect(
      await verifyApprovalToken(keys, exploding, nonces, token, {
        issuer: ISSUER,
        tenantId: TENANT,
        environment: 'test',
        runId: RUN_ID,
        stepId: POST_FEES,
        actionHash: claims.ah,
        usedFor: 'k',
      }),
    ).toEqual({ ok: false, reason: 'internal_error' });
  });

  it('is minted only for an approved request for a denied call', async () => {
    const { signer, clock, request } = await setup();
    const random = new CountingBytes();
    const mint = (candidate: ApprovalRequest, ttlSeconds?: number) =>
      mintApprovalToken(signer, clock, random, {
        issuer: ISSUER,
        request: candidate,
        approver: BEN,
        ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
      });
    await expect(mint({ ...request, state: 'pending' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(mint({ ...request, state: 'rejected' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(mint({ ...request, origin: 'gate' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(mint(request, 0)).rejects.toMatchObject({ code: 'validation' });
    const first = await mint(request);
    const second = await mint(request);
    expect(first.claims.nonce).not.toBe(second.claims.nonce);
  });
});

describe('run context', () => {
  const bundle = compiledBundle();
  const input = (stepId = POST_FEES): RunContextInput =>
    buildRunContextInput({
      issuer: ISSUER,
      tenantId: TENANT,
      environment: 'test',
      runId: RUN_ID,
      stepId,
      bundle,
      initiator: 'hook_manifest',
      connections: { tms: CONNECTION_ID, slack: CONNECTION_ID, mail: CONNECTION_ID },
      startedAt: T0,
      generation: 0,
    });

  async function setup() {
    const keys = new FakeKeys();
    const signer = keys.signer('alias/bosun-dev-tokens');
    const clock = new FakeClock();
    const signed = await signRunContext(signer, clock, input(), { ttlSeconds: 600 });
    const expected: RunContextExpectation = { issuer: ISSUER, tenantId: TENANT, environment: 'test' };
    const verify = (token: string | undefined, overrides: Partial<RunContextExpectation> = {}) =>
      verifyRunContext(keys, clock, token, { ...expected, ...overrides });
    return { keys, signer, clock, ...signed, verify };
  }

  it('is built from the bundle: the step allow-list, limits, persona, budget and deadline', () => {
    expect(input()).toEqual({
      iss: ISSUER,
      tid: TENANT,
      env: 'test',
      run: RUN_ID,
      step: 'post-fees',
      wfv: 'manifest-discrepancy@1',
      bundle: bundle.bundleHash,
      ini: 'hook_manifest',
      obo: 'svc-ocean-import',
      tools: ['tms___postCharge', 'tms___voidCharge'],
      conn: { tms: CONNECTION_ID },
      limits: { tms___postCharge: { sumMinor: 50000 } },
      budget: 100,
      deadline: Date.parse(T0) / 1000 + 72 * 3600,
      gen: 0,
    });
    expect(() => input(StepIdSchema.parse('validate'))).toThrowError(/no tool binding/);
    expect(() =>
      buildRunContextInput({
        issuer: ISSUER,
        tenantId: TENANT,
        environment: 'test',
        runId: RUN_ID,
        stepId: POST_FEES,
        bundle,
        initiator: 'x',
        connections: {},
        startedAt: T0,
        generation: 0,
      }),
    ).toThrowError(/No connection/);
  });

  it('verifies for the tenant and environment it was signed for', async () => {
    const { token, claims, verify } = await setup();
    expect(claims).toMatchObject({ typ: 'bosun.run-context', exp: claims.iat + 600 });
    expect(await verify(token)).toEqual({ ok: true, claims });
    expect(await verify(token, { headers: { stepId: 'post-fees', policySessionId: RUN_ID } })).toEqual({
      ok: true,
      claims,
    });
  });

  it('lives for at most 15 minutes', async () => {
    const { signer, clock, keys } = await setup();
    await expect(signRunContext(signer, clock, input(), { ttlSeconds: 901 })).rejects.toMatchObject({
      code: 'validation',
    });
    await expect(signRunContext(signer, clock, input(), { ttlSeconds: 0 })).rejects.toMatchObject({
      code: 'validation',
    });
    const byDefault = await signRunContext(signer, clock, input());
    expect(byDefault.claims.exp - byDefault.claims.iat).toBe(900);
    // A context signed by the right key with a longer life is still refused.
    const iat = Math.floor(clock.now().getTime() / 1000);
    const long = await signClaims(signer, { ...input(), typ: 'bosun.run-context', iat, exp: iat + 3600 });
    expect(
      await verifyRunContext(keys, clock, long, { issuer: ISSUER, tenantId: TENANT, environment: 'test' }),
    ).toEqual({ ok: false, reason: 'lifetime_too_long' });
  });

  it.each([
    ['wrong_issuer', { issuer: 'bosun-demo' }],
    ['wrong_tenant', { tenantId: OTHER_TENANT }],
    ['wrong_environment', { environment: 'prod' }],
    ['step_mismatch', { headers: { stepId: 'correct-weight', policySessionId: RUN_ID } }],
    ['step_mismatch', { headers: { stepId: undefined, policySessionId: RUN_ID } }],
    ['session_mismatch', { headers: { stepId: 'post-fees', policySessionId: OTHER_RUN_ID } }],
    ['session_mismatch', { headers: { stepId: 'post-fees', policySessionId: undefined } }],
  ] as const)('denies with %s', async (reason, overrides) => {
    const { token, verify } = await setup();
    expect(await verify(token, overrides)).toEqual({ ok: false, reason });
  });

  it('denies when expired, not yet valid, or past the run deadline', async () => {
    const { token, verify, clock, signer, keys } = await setup();
    clock.advanceSeconds(-5);
    expect(await verify(token)).toEqual({ ok: false, reason: 'not_yet_valid' });
    expect((await verify(token, { clockSkewSeconds: 5 })).ok).toBe(true);
    clock.advanceSeconds(5 + 599);
    expect((await verify(token)).ok).toBe(true);
    clock.advanceSeconds(1);
    expect(await verify(token)).toEqual({ ok: false, reason: 'expired' });

    const late = new FakeClock();
    late.advanceSeconds(72 * 3600 - 10);
    const nearDeadline = await signRunContext(signer, late, input(), { ttlSeconds: 600 });
    late.advanceSeconds(10);
    expect(
      await verifyRunContext(keys, late, nearDeadline.token, {
        issuer: ISSUER,
        tenantId: TENANT,
        environment: 'test',
      }),
    ).toEqual({ ok: false, reason: 'deadline_passed' });
  });

  it('fails closed on every verifier error', async () => {
    const { token, verify, keys, signer, claims } = await setup();
    expect(await verify(undefined)).toEqual({ ok: false, reason: 'missing' });
    expect(await verify('a.b')).toEqual({ ok: false, reason: 'malformed' });
    expect(
      await verify(
        tamper(token, (changed) => {
          changed.tools = ['tms___cancelShipment'];
        }),
      ),
    ).toEqual({ ok: false, reason: 'bad_signature' });
    expect(
      await verify(
        tamper(token, (changed) => {
          changed.tid = 'northwind';
        }),
      ),
    ).toEqual({ ok: false, reason: 'bad_signature' });
    expect(await verify(await signClaims(keys.foreignSigner('alias/bosun-dev-tokens'), claims))).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
    expect(await verify(await signClaims(signer, { ...claims, typ: 'bosun.approval' }))).toEqual({
      ok: false,
      reason: 'wrong_type',
    });
    expect(await verify(await signClaims(signer, { typ: 'bosun.run-context', tid: TENANT }))).toEqual({
      ok: false,
      reason: 'invalid_claims',
    });
    keys.failure = new Error('KMS is not reachable');
    expect(await verify(token)).toEqual({ ok: false, reason: 'verifier_error' });
    keys.failure = undefined;
    const exploding = {
      now: () => {
        throw new Error('no clock');
      },
    };
    expect(
      await verifyRunContext(keys, exploding, token, {
        issuer: ISSUER,
        tenantId: TENANT,
        environment: 'test',
      }),
    ).toEqual({ ok: false, reason: 'internal_error' });
  });

  it('says whether the step may call a tool at all, on a lane', async () => {
    const { claims } = await setup();
    expect(authorizeCall(claims, 'tms___postCharge', 'step')).toEqual({
      allowed: true,
      tool: 'tms___postCharge',
      connectionId: CONNECTION_ID,
    });
    expect(authorizeCall(claims, 'tms___postCharge', 'approved', postCharge)).toMatchObject({
      allowed: true,
    });
    // Not on the step's allow-list, whatever the caller says.
    expect(authorizeCall(claims, 'tms___cancelShipment', 'step')).toEqual({
      allowed: false,
      reason: 'tool_not_in_step',
    });
    expect(authorizeCall(claims, 'tms___getShipment', 'step')).toEqual({
      allowed: false,
      reason: 'tool_not_in_step',
    });
    expect(authorizeCall(claims, 'not a tool', 'step')).toEqual({ allowed: false, reason: 'unknown_tool' });
    expect(authorizeCall(claims, 'tms___postCharge', JSON.parse('"admin"'))).toEqual({
      allowed: false,
      reason: 'unknown_tool',
    });
    // The agent lane reaches only reads and low-risk writes, even for a tool on the allow-list.
    expect(authorizeCall(claims, 'tms___postCharge', 'agent', postCharge)).toEqual({
      allowed: false,
      reason: 'lane_forbids_tool',
    });
    expect(authorizeCall(claims, 'tms___postCharge', 'step', tool('tms___voidCharge'))).toEqual({
      allowed: false,
      reason: 'unknown_tool',
    });
    const reads = {
      ...claims,
      tools: [tool('tms___getShipment').mcpName, tool('tms___createException').mcpName],
    };
    expect(authorizeCall(reads, 'tms___getShipment', 'agent', tool('tms___getShipment'))).toMatchObject({
      allowed: true,
    });
    expect(
      authorizeCall(reads, 'tms___createException', 'agent', tool('tms___createException')),
    ).toMatchObject({ allowed: true });
    // The approved lane exists for writes only.
    expect(authorizeCall(reads, 'tms___getShipment', 'approved', tool('tms___getShipment'))).toEqual({
      allowed: false,
      reason: 'lane_forbids_tool',
    });
    expect(authorizeCall({ ...claims, conn: {} }, 'tms___postCharge', 'step')).toEqual({
      allowed: false,
      reason: 'no_connection',
    });
  });
});
