import {
  allRoutes,
  approvalTokenObjectKey,
  RunIdSchema,
  Sha256HexSchema,
  STEP_ERRORS,
  StepIdSchema,
  TenantIdSchema,
} from '@bosun/contracts';
import { type NonceStore, verifyApprovalToken } from '@bosun/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '../src/lib/ids.ts';
import { errorCode, ok, request } from './support/api.ts';
import { approvalMessage, queueMessage } from './support/events.ts';
import { createHarness, type Harness, SUBJECTS } from './support/harness.ts';
import { liveInTest, requestApproval, startRun } from './support/scenario.ts';

let h: Harness;
let runId = '';

beforeAll(async () => {
  h = await createHarness();
  const live = await liveInTest(h);
  runId = await startRun(h, live.sample);
}, 120_000);

afterAll(async () => {
  await h.close();
});

const nonces: NonceStore = {
  burned: new Map<string, string>(),
  async burn(use) {
    const previous = this.burned.get(use.nonce);
    if (previous !== undefined) return previous === use.usedFor;
    this.burned.set(use.nonce, use.usedFor);
    return true;
  },
} as NonceStore & { burned: Map<string, string> };

describe('deciding an approval', () => {
  it('refuses the person who started the run', async () => {
    const approvalId = await requestApproval(h, runId, {
      amountMinor: 20_000,
      requestedBy: SUBJECTS.carla ?? '',
    });
    const detail = allRoutes.getApproval.response.parse(
      await ok(h, 'carla', 'getApproval', { params: { approvalId } }),
    );
    expect(detail.canDecide).toBe(false);
    expect(detail.cannotDecideReason).toBe('You started this run.');
    const response = await request(h, 'carla', 'decideApproval', {
      params: { approvalId },
      body: { verdict: 'approve' },
    });
    expect(response.statusCode).toBe(403);
    expect(h.ports.executions.taskResults).toHaveLength(0);
  });

  it('refuses an approver whose limit is below the amount', async () => {
    // EUR 1,500 against Carla's EUR 1,000.
    const approvalId = await requestApproval(h, runId, { amountMinor: 150_000 });
    const response = await request(h, 'carla', 'decideApproval', {
      params: { approvalId },
      body: { verdict: 'approve' },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { details: { reason: 'limit_too_low' } } });
  });

  it('refuses a member without the required role', async () => {
    const approvalId = await requestApproval(h, runId, { amountMinor: 20_000 });
    const response = await request(h, 'ben', 'decideApproval', {
      params: { approvalId },
      body: { verdict: 'approve' },
    });
    expect(response.statusCode).toBe(403);
  });

  it('requires a reason to reject, not to approve', async () => {
    const approvalId = await requestApproval(h, runId, { amountMinor: 20_000 });
    const response = await request(h, 'carla', 'decideApproval', {
      params: { approvalId },
      body: { verdict: 'reject' },
    });
    expect(response.statusCode).toBe(400);
    const rejected = allRoutes.decideApproval.response.parse(
      await ok(h, 'carla', 'decideApproval', {
        params: { approvalId },
        body: { verdict: 'reject', reason: 'The ticket is illegible.' },
      }),
    );
    expect(rejected.approval.state).toBe('rejected');
    expect(rejected.decision.tokenNonce).toBeUndefined();
    // The run records who decided from the task's output, so the decider is the one the decision names.
    expect(rejected.decision.decidedBy).toBe(SUBJECTS.carla);
    expect(h.ports.executions.taskResults.at(-1)?.result).toEqual({
      success: { decision: 'rejected', approvalId, decidedBy: rejected.decision.decidedBy },
    });
  });

  it('mints a token bound to the action hash, and takes one decision only', async () => {
    const approvalId = await requestApproval(h, runId, { amountMinor: 45_000 });
    const decided = allRoutes.decideApproval.response.parse(
      await ok(h, 'carla', 'decideApproval', { params: { approvalId }, body: { verdict: 'approve' } }),
    );
    expect(decided.approval.state).toBe('approved');
    const tenantId = TenantIdSchema.parse('hanse');
    const token = h.ports.objects.text(
      approvalTokenObjectKey(tenantId, 'test', RunIdSchema.parse(runId), decided.approval.approvalId),
    );
    expect(token).toBeDefined();
    const expectation = {
      issuer: 'bosun-dev',
      tenantId,
      environment: 'test' as const,
      runId: RunIdSchema.parse(runId),
      stepId: StepIdSchema.parse('post-fee'),
      usedFor: 'idem-1',
    };
    const other = await verifyApprovalToken(h.ports.approvalSigner, h.clock, nonces, token, {
      ...expectation,
      actionHash: Sha256HexSchema.parse('b'.repeat(64)),
    });
    expect(other.ok).toBe(false);
    const bound = await verifyApprovalToken(h.ports.approvalSigner, h.clock, nonces, token, {
      ...expectation,
      actionHash: Sha256HexSchema.parse('a'.repeat(64)),
    });
    expect(bound.ok).toBe(true);
    expect(h.ports.executions.taskResults.at(-1)).toMatchObject({
      result: { success: { decision: 'approved', approvalId, decidedBy: SUBJECTS.carla } },
    });
    // The task token went to Step Functions and never into an answer.
    expect(JSON.stringify(decided)).not.toContain('task-token-secret');

    const again = await request(h, 'carla', 'decideApproval', {
      params: { approvalId },
      body: { verdict: 'approve' },
    });
    expect(again.statusCode).toBe(409);
    expect(errorCode(again)).toBe('conflict');
    const sam = await request(h, 'sam', 'decideApproval', {
      params: { approvalId },
      body: { verdict: 'reject', reason: 'No.' },
    });
    expect(sam.statusCode).toBe(409);
  });

  it('accepts the same request twice from the queue without a second record', async () => {
    const approvalId = await requestApproval(h, runId, { amountMinor: 10_000 });
    const before = allRoutes.listApprovals.response.parse(await ok(h, 'carla', 'listApprovals'));
    const count = before.approvals.filter((approval) => approval.approvalId === approvalId).length;
    expect(count).toBe(1);
  });
});

describe('expiry', () => {
  it('refuses a newer callback for a different action or role and never reopens a decision', async () => {
    const approvalId = newId('apr', h.clock.now());
    const first = approvalMessage({
      tenantId: 'hanse',
      environment: 'test',
      runId,
      approvalId,
      authoredBy: SUBJECTS.ben ?? '',
      requestedBy: SUBJECTS.dev ?? '',
      amountMinor: 30_000,
      expiresAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
      escalateTo: 'finance-approver',
    });
    const deliver = (body: unknown) => h.services.approvals.intake(queueMessage(body));
    await deliver(first);
    const replacement = { ...first, taskToken: 'test-retry', attempt: 1 };
    for (const change of [{ actionHash: 'b'.repeat(64) }, { requiredRole: 'finance-approver' }]) {
      await expect(deliver({ ...replacement, ...change })).rejects.toMatchObject({ code: 'conflict' });
    }
    await ok(h, 'carla', 'decideApproval', { params: { approvalId }, body: { verdict: 'approve' } });
    expect(h.ports.executions.taskResults.at(-1)?.taskToken).toBe(first.taskToken);
    await deliver(replacement);
    const detail = allRoutes.getApproval.response.parse(
      await ok(h, 'carla', 'getApproval', { params: { approvalId } }),
    );
    expect(detail.approval.state).toBe('approved');
    expect(detail.canDecide).toBe(false);
  });

  it.each(['sweep first', 'message first', 'first message delayed'])(
    'answers only the current escalation token (%s)',
    async (order) => {
      const approvalId = newId('apr', h.clock.now());
      const first = approvalMessage({
        tenantId: 'hanse',
        environment: 'test',
        runId,
        approvalId,
        authoredBy: SUBJECTS.ben ?? '',
        requestedBy: SUBJECTS.dev ?? '',
        amountMinor: 30_000,
        expiresAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
        escalateTo: 'finance-approver',
      });
      const deliver = (body: unknown) => h.services.approvals.intake(queueMessage(body));
      const decide = (user: string) =>
        request(h, user, 'decideApproval', { params: { approvalId }, body: { verdict: 'approve' } });
      if (order !== 'first message delayed') await deliver(first);
      h.clock.advance(61_000);
      if (order === 'sweep first') {
        await h.services.approvals.sweep(new AbortController().signal);
        const detail = allRoutes.getApproval.response.parse(
          await ok(h, 'sam', 'getApproval', { params: { approvalId } }),
        );
        expect(detail.canDecide).toBe(false);
        expect((await decide('sam')).statusCode).toBe(409);
      }
      const escalated = {
        ...first,
        stage: 'escalated',
        requiredRole: 'finance-approver',
        escalateTo: undefined,
        expiresAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
        taskToken: 'test-old',
      };
      await deliver(escalated);
      await deliver({ ...escalated, attempt: 1, taskToken: 'test-new' });
      await deliver(escalated);
      await deliver({ ...first, attempt: 3 });
      await h.services.approvals.sweep(new AbortController().signal);
      expect((await decide('carla')).statusCode).toBe(403);
      expect((await decide('sam')).statusCode).toBe(200);
      expect(h.ports.executions.taskResults.at(-1)?.taskToken).toBe('test-new');
    },
  );

  it('escalates once, then expires and fails the task with the expiry error', async () => {
    const results = h.ports.executions.taskResults.length;
    const approvalId = await requestApproval(h, runId, {
      amountMinor: 30_000,
      escalateTo: 'finance-approver',
      expiresInMs: 60_000,
    });
    h.clock.advance(61_000);
    expect(await h.services.approvals.sweep(new AbortController().signal)).toBeGreaterThan(0);
    const escalated = allRoutes.getApproval.response.parse(
      await ok(h, 'sam', 'getApproval', { params: { approvalId } }),
    );
    expect(escalated.approval).toMatchObject({ state: 'escalated', requiredRole: 'finance-approver' });
    // Carla no longer holds the role it needs.
    expect(
      allRoutes.getApproval.response.parse(await ok(h, 'carla', 'getApproval', { params: { approvalId } }))
        .canDecide,
    ).toBe(false);
    expect(h.ports.executions.taskResults).toHaveLength(results);

    h.clock.advance(61_000);
    await h.services.approvals.sweep(new AbortController().signal);
    const expired = allRoutes.getApproval.response.parse(
      await ok(h, 'sam', 'getApproval', { params: { approvalId } }),
    );
    expect(expired.approval.state).toBe('expired');
    expect(h.ports.executions.taskResults.at(-1)?.result).toEqual({
      failure: {
        error: STEP_ERRORS.approvalExpired,
        cause: 'No eligible person decided before the request expired.',
      },
    });
    const late = await request(h, 'sam', 'decideApproval', {
      params: { approvalId },
      body: { verdict: 'approve' },
    });
    expect(late.statusCode).toBe(409);
  });
});
