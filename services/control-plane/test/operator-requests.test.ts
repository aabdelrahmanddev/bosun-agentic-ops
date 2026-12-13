import {
  allRoutes,
  OperatorRequestMessageSchema,
  type OperatorRequestState,
  TenantIdSchema,
} from '@bosun/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { newId } from '../src/lib/ids.ts';
import { requestQueueHandler } from '../src/workers/request-queue.ts';
import { errorCode, ok, request } from './support/api.ts';
import { approvalMessage, queueMessage } from './support/events.ts';
import { createHarness, type Harness, SUBJECTS } from './support/harness.ts';
import { liveInTest, startRun } from './support/scenario.ts';

/**
 * Operator requests from the executor (`OperatorRequestMessage`, `kind: 'operator'`): taken from the shared request
 * queue, stored under the tenant's row-level security, shown to the tenant's operators and owners only (through the
 * contract's routes), and answered once with `SendTaskSuccess` carrying `OperatorTaskOutput` on the run's task token.
 */

let h: Harness;
let runId = '';
let sample: Record<string, unknown> = {};
let handle: (message: ReturnType<typeof queueMessage>) => Promise<boolean>;
const hanse = TenantIdSchema.parse('hanse');

beforeAll(async () => {
  h = await createHarness();
  const live = await liveInTest(h);
  sample = live.sample;
  runId = await startRun(h, sample);
  handle = requestQueueHandler({ approvals: h.services.approvals, operators: h.services.operators });
}, 120_000);

afterAll(async () => {
  await h.close();
});

async function list(person: string, state?: OperatorRequestState) {
  return allRoutes.listOperatorRequests.response.parse(
    await ok(h, person, 'listOperatorRequests', state === undefined ? {} : { query: { state } }),
  ).requests;
}

async function detail(person: string, requestId: string) {
  return allRoutes.getOperatorRequest.response.parse(
    await ok(h, person, 'getOperatorRequest', { params: { requestId } }),
  );
}

function decide(person: string, requestId: string, body: { decision: string; reason: string }) {
  return request(h, person, 'decideOperatorRequest', { params: { requestId }, body });
}

let tokens = 0;

/** An operator request as the executor sends it for a fee post whose outcome stayed unknown. */
function operatorMessage(
  fields: { runId?: string; tenantId?: string; stepId?: string; taskToken?: string; at?: number } = {},
) {
  tokens += 1;
  return OperatorRequestMessageSchema.parse({
    kind: 'operator',
    tenantId: fields.tenantId ?? 'hanse',
    environment: 'test',
    runId: fields.runId ?? runId,
    stepId: fields.stepId ?? 'post-fee',
    reason: 'outcome_unknown',
    tool: 'tms___postCharge',
    idempotencyKey: `hanse:test:${fields.runId ?? runId}:post-fee`,
    actionHash: 'c'.repeat(64),
    ledgerState: 'RESERVED',
    requestedAt: new Date(h.clock.now().getTime() + (fields.at ?? 0)).toISOString(),
    taskToken: fields.taskToken ?? `operator-task-token-${tokens}`,
  });
}

async function openFor(stepId: string) {
  const open = await list('carla', 'open');
  return open.filter((request) => request.runId === runId && request.stepId === stepId);
}

describe('intake', () => {
  it('stores a request from the shared queue and shows it only to its tenant’s operators and owners', async () => {
    const message = operatorMessage({ taskToken: 'operator-task-token-secret' });
    expect(await handle(queueMessage(message, 'op-1'))).toBe(true);

    const carla = await list('carla');
    expect(carla).toHaveLength(1);
    expect(carla[0]).toMatchObject({
      runId,
      stepId: 'post-fee',
      reason: 'outcome_unknown',
      tool: 'tms___postCharge',
      ledgerState: 'RESERVED',
      state: 'open',
      runStatus: 'queued',
    });
    expect(await list('anna', 'open')).toHaveLength(1);
    // The task token is a capability to resume the run: it never leaves the registry.
    const requestId = carla[0]?.requestId ?? '';
    const shown = await detail('carla', requestId);
    expect(shown.canDecide).toBe(true);
    expect(JSON.stringify([carla, shown])).not.toContain('operator-task-token-secret');

    // An author is not an operator; another tenant's owner sees nothing and finds nothing.
    const asAuthor = await request(h, 'ben', 'listOperatorRequests');
    expect([asAuthor.statusCode, errorCode(asAuthor)]).toEqual([403, 'forbidden']);
    expect(await list('nora')).toEqual([]);
    const foreign = await request(h, 'nora', 'getOperatorRequest', { params: { requestId } });
    expect([foreign.statusCode, errorCode(foreign)]).toEqual([404, 'not_found']);
    const foreignDecision = await decide('nora', requestId, { decision: 'continue', reason: 'Not mine.' });
    expect([foreignDecision.statusCode, errorCode(foreignDecision)]).toEqual([404, 'not_found']);
    const seenByNorthwind = await h.db.tenant(TenantIdSchema.parse('northwind'), (sql) =>
      sql.one(Count, `SELECT count(*) AS count FROM operator_requests WHERE tenant_id = 'hanse'`),
    );
    expect(seenByNorthwind.count).toBe(0);
  });

  it('refuses a message that names another tenant’s run, or is malformed', async () => {
    const before = await list('carla');
    expect(await handle(queueMessage(operatorMessage({ tenantId: 'northwind' }), 'op-foreign'))).toBe(false);
    expect(
      await handle(queueMessage(operatorMessage({ runId: newId('run', h.clock.now()) }), 'op-unknown')),
    ).toBe(false);
    expect(await handle(queueMessage({ kind: 'operator', runId }, 'op-malformed'))).toBe(false);
    expect(await list('carla')).toHaveLength(before.length);
  });

  it('narrows the list to one run, of the tenant’s own runs only', async () => {
    const otherRun = await startRun(h, sample);
    expect(
      await handle(queueMessage(operatorMessage({ runId: otherRun, stepId: 'notify' }), 'op-other')),
    ).toBe(true);
    const byRun = async (person: string, filterRun: string) =>
      allRoutes.listOperatorRequests.response.parse(
        await ok(h, person, 'listOperatorRequests', { query: { runId: filterRun } }),
      ).requests;
    expect((await byRun('carla', otherRun)).map((parked) => [parked.runId, parked.stepId])).toEqual([
      [otherRun, 'notify'],
    ]);
    expect((await byRun('carla', runId)).every((parked) => parked.runId === runId)).toBe(true);
    expect(await byRun('carla', runId)).not.toHaveLength(0);
    // Naming a Hanse run gives Northwind nothing: the filter narrows what row-level security lets it see.
    expect(await byRun('nora', otherRun)).toEqual([]);
    const malformed = await request(h, 'carla', 'listOperatorRequests', { query: { runId: 'run_1' } });
    expect([malformed.statusCode, errorCode(malformed)]).toEqual([400, 'validation']);
  });

  it('takes a redelivery once, and lets a later park of the step supersede the open request', async () => {
    const first = operatorMessage({ stepId: 'notify-customer', at: 1_000 });
    expect(await handle(queueMessage(first, 'op-a'))).toBe(true);
    expect(await handle(queueMessage(first, 'op-a-again'))).toBe(true);
    const [opened] = await openFor('notify-customer');
    expect(await openFor('notify-customer')).toHaveLength(1);

    // The task attempt failed after sending; Step Functions started another, with a new token.
    const second = operatorMessage({ stepId: 'notify-customer', at: 2_000 });
    expect(await handle(queueMessage(second, 'op-b'))).toBe(true);
    const open = await openFor('notify-customer');
    expect(open).toHaveLength(1);
    expect(open[0]?.requestId).not.toBe(opened?.requestId);
    const replaced = await detail('carla', opened?.requestId ?? '');
    expect(replaced.request.state).toBe('superseded');
    expect(replaced.canDecide).toBe(false);

    // A late copy of an older park, with its own token, is stored as superseded and never offered.
    expect(await handle(queueMessage(operatorMessage({ stepId: 'notify-customer', at: 500 }), 'op-c'))).toBe(
      true,
    );
    expect((await openFor('notify-customer')).map((request) => request.requestId)).toEqual([
      open[0]?.requestId,
    ]);
    const stale = await decide('carla', opened?.requestId ?? '', {
      decision: 'continue',
      reason: 'Settled in the TMS.',
    });
    expect([stale.statusCode, errorCode(stale)]).toEqual([409, 'conflict']);
  });

  it('still hands approval requests, which have no kind, to the approval inbox', async () => {
    const approvalId = newId('apr', h.clock.now());
    const message = approvalMessage({
      tenantId: 'hanse',
      environment: 'test',
      runId,
      approvalId,
      authoredBy: SUBJECTS.ben ?? '',
      requestedBy: SUBJECTS.dev ?? '',
      amountMinor: 10_000,
      expiresAt: new Date(h.clock.now().getTime() + 3_600_000).toISOString(),
    });
    expect(await handle(queueMessage(message, 'apr-1'))).toBe(true);
    const inbox = allRoutes.listApprovals.response.parse(await ok(h, 'carla', 'listApprovals'));
    expect(inbox.approvals.map((approval) => approval.approvalId)).toContain(approvalId);
  });
});

describe('decisions', () => {
  it('answers the task token with the decision, audits it, and refuses a second answer', async () => {
    expect(
      await handle(
        queueMessage(operatorMessage({ stepId: 'correct-weight', taskToken: 'tok-weight' }), 'op-w'),
      ),
    ).toBe(true);
    const [parked] = await openFor('correct-weight');
    const requestId = parked?.requestId ?? '';
    const results = h.ports.executions.taskResults.length;

    const decided = allRoutes.decideOperatorRequest.response.parse(
      await ok(h, 'carla', 'decideOperatorRequest', {
        params: { requestId },
        body: { decision: 'continue', reason: '  The TMS shows the correction; the write landed.  ' },
      }),
    );
    expect(decided.request.state).toBe('decided');
    expect(decided.decision).toMatchObject({
      decision: 'continue',
      decidedBy: SUBJECTS.carla,
      reason: 'The TMS shows the correction; the write landed.',
    });
    expect(h.ports.executions.taskResults).toHaveLength(results + 1);
    // The starter session of the request's own tenant environment answers the token the executor sent.
    expect(h.ports.executions.taskResults.at(-1)).toMatchObject({
      tenantId: 'hanse',
      environment: 'test',
      taskToken: 'tok-weight',
      result: { success: { decision: 'continue' } },
    });

    const audit = await h.db.tenant(hanse, (sql) =>
      sql.one(
        AuditRow,
        `SELECT actor, action, details FROM audit_log WHERE subject = $1 AND action LIKE 'operator.%'`,
        [requestId],
      ),
    );
    expect(audit).toMatchObject({
      actor: SUBJECTS.carla,
      action: 'operator.continue',
      details: {
        runId,
        stepId: 'correct-weight',
        parkReason: 'outcome_unknown',
        tool: 'tms___postCharge',
        ledgerState: 'RESERVED',
        reason: 'The TMS shows the correction; the write landed.',
      },
    });

    const second = await decide('anna', requestId, { decision: 'abandon', reason: 'Changed my mind.' });
    expect([second.statusCode, errorCode(second)]).toEqual([409, 'conflict']);
    expect(h.ports.executions.taskResults).toHaveLength(results + 1);
    expect(await detail('anna', requestId)).toMatchObject({
      canDecide: false,
      decision: { decision: 'continue' },
    });
  });

  it('sends each decision as the state machine’s park state reads it', async () => {
    for (const decision of ['retry', 'abandon'] as const) {
      const stepId = `step-${decision}`;
      expect(await handle(queueMessage(operatorMessage({ stepId }), `op-${decision}`))).toBe(true);
      const [parked] = await openFor(stepId);
      await ok(h, 'dev', 'decideOperatorRequest', {
        params: { requestId: parked?.requestId ?? '' },
        body: { decision, reason: `Operator chose ${decision}.` },
      });
      expect(h.ports.executions.taskResults.at(-1)?.result).toEqual({ success: { decision } });
    }
  });

  it('requires the operator or owner role, and a reason', async () => {
    expect(await handle(queueMessage(operatorMessage({ stepId: 'needs-reason' }), 'op-r'))).toBe(true);
    const [open] = await openFor('needs-reason');
    const requestId = open?.requestId ?? '';
    const author = await decide('ben', requestId, { decision: 'retry', reason: 'I wrote it.' });
    expect([author.statusCode, errorCode(author)]).toEqual([403, 'forbidden']);
    const blank = await decide('carla', requestId, { decision: 'retry', reason: '   ' });
    expect([blank.statusCode, errorCode(blank)]).toEqual([400, 'validation']);
    expect((await openFor('needs-reason')).map((still) => still.requestId)).toEqual([requestId]);
  });

  it('refuses to resume a run that has ended', async () => {
    expect(await handle(queueMessage(operatorMessage({ stepId: 'after-cancel' }), 'op-x'))).toBe(true);
    const [open] = await openFor('after-cancel');
    await h.db.tenant(hanse, (sql) =>
      sql.exec(`UPDATE runs SET status = 'cancelled', ended_at = now() WHERE run_id = $1`, [runId]),
    );
    const results = h.ports.executions.taskResults.length;
    const ended = await decide('carla', open?.requestId ?? '', { decision: 'retry', reason: 'Try again.' });
    expect([ended.statusCode, errorCode(ended)]).toEqual([409, 'conflict']);
    expect(h.ports.executions.taskResults).toHaveLength(results);
  });
});

const Count = z.object({ count: z.coerce.number() });
const AuditRow = z.object({
  actor: z.string(),
  action: z.string(),
  details: z.record(z.string(), z.unknown()),
});
