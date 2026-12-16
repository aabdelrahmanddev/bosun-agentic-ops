import { describe, expect, it } from 'vitest';
import { describeTrace } from '../src/modules/learn/service.ts';
import { RunScript } from './support/events.ts';

/** The trace of a finished run that Learn gives the model proposing improvements. */

describe('the trace Learn gives the model', () => {
  it('tells an approval that moved to the next role from one that ended without a decision', () => {
    // The events the executor emits for an escalating approval nobody decides (D-038): the first stage's expiry
    // opens the next role's request, and only the last stage's expiry ends the request.
    const run = new RunScript('hanse', 'test', 'run_01J00000000000000000000001');
    const approval = { stepId: 'post-fees', approvalId: 'apr_01J00000000000000000000001' };
    const requested = (requiredRole: string) =>
      run.event({
        type: 'approval.requested',
        ...approval,
        actionHash: 'a'.repeat(64),
        requiredRole,
        expiresAt: '2026-12-15T09:00:00.000Z',
      });
    const trace = describeTrace([
      requested('ops-approver'),
      run.event({ type: 'run.parked', reason: 'approval', stepId: 'post-fees' }),
      run.event({ type: 'approval.expired', ...approval, escalatedTo: 'finance-approver' }),
      requested('finance-approver'),
      run.event({ type: 'run.parked', reason: 'approval', stepId: 'post-fees' }),
      run.event({ type: 'approval.expired', ...approval }),
      run.event({ type: 'run.resumed', stepId: 'post-fees' }),
    ]);

    expect(trace.split('\n')).toEqual([
      '#0 post-fees: approval requested from ops-approver',
      '#1 run.parked',
      '#2 post-fees: approval not decided in time; the request moved to finance-approver',
      '#3 post-fees: approval requested from finance-approver',
      '#4 run.parked',
      '#5 post-fees: approval not decided in time; the request ended',
      '#6 run.resumed',
    ]);
  });
});
