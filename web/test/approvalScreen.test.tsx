import { type AnyRouteResponse, DEMO_TOOL_CATALOGUE } from '@bosun/contracts';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ApprovalDecision } from '../src/screens/approvals/ApprovalScreen.tsx';
import { fixtureWorkspace, startParkedRun } from './fixtureClock.ts';
import { recordingTransport, renderWithServices } from './harness.tsx';

const tool = DEMO_TOOL_CATALOGUE.find((descriptor) => descriptor.mcpName === 'tms___postCharge');

/** The pending request of the scripted run, and a transport that records the decision sent for it. */
async function pendingRequest() {
  const workspace = fixtureWorkspace();
  const { approval } = await startParkedRun(workspace);
  const detail = await workspace.api.call('getApproval', { params: { approvalId: approval.approvalId } });
  const me = await workspace.api.call('me');
  const { membership } = me;
  const answer: AnyRouteResponse<'decideApproval'> = {
    approval: { ...approval, state: 'approved' },
    decision: {
      approvalId: approval.approvalId,
      verdict: 'approve',
      decidedBy: membership.userId,
      reason: 'recorded',
      decidedAt: '2026-12-13T09:05:00.000Z',
    },
  };
  const { evidence } = await workspace.api.call('getApprovalEvidence', {
    params: { approvalId: approval.approvalId },
  });
  const { transport, requests } = recordingTransport({
    decideApproval: answer,
    me,
    getApprovalEvidence: { evidence },
  });
  // The screen also asks who is signed in, to put a name to the decision. Only decisions are counted here.
  return { detail, transport, sent: () => requests.filter((request) => request.route === 'decideApproval') };
}

const reasonField = () => screen.getByRole('textbox', { name: 'Your reason' });

describe('the approval screen', () => {
  it('shows what will happen, why a person is asked, and the amount against the approver’s limit', async () => {
    const { detail, transport } = await pendingRequest();
    renderWithServices(<ApprovalDecision detail={detail} limitMinor={100_000} tool={tool} />, transport);

    expect(screen.getByRole('heading', { name: 'What will happen' })).toBeTruthy();
    expect(screen.getByText('BXFU9066937')).toBeTruthy();
    expect(screen.getByText('REWEIGH_FEE')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Why you are asked' })).toBeTruthy();
    expect(screen.getByText(/this third fee would bring the run's total to €540\.00/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'The risk' })).toBeTruthy();
    // The amount is stated twice on purpose: as a value of the call, and against the approver's limit.
    expect(screen.getAllByText('€180.00')).toHaveLength(2);
    expect(screen.getByText('€1,000.00')).toBeTruthy();
    expect(screen.getByText(/It moves or commits money\./)).toBeTruthy();
    expect(screen.getByText(/undone with Void charge/)).toBeTruthy();
    expect(screen.getByText('Waiting for ops approver')).toBeTruthy();
  });

  it('does not send a rejection without a reason, and says why', async () => {
    const { detail, transport, sent } = await pendingRequest();
    renderWithServices(<ApprovalDecision detail={detail} limitMinor={100_000} tool={tool} />, transport);

    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    expect(screen.getByRole('alert').textContent).toContain('Say why you reject it');
    expect(reasonField().getAttribute('aria-invalid')).toBe('true');

    // Blank space is not a reason either.
    fireEvent.change(reasonField(), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    expect(sent()).toHaveLength(0);
  });

  it('sends a rejection with the reason to the decision route of this request', async () => {
    const { detail, transport, sent } = await pendingRequest();
    renderWithServices(<ApprovalDecision detail={detail} limitMinor={100_000} tool={tool} />, transport);

    fireEvent.change(reasonField(), { target: { value: '  The third container was not weighed.  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({
      route: 'decideApproval',
      method: 'POST',
      path: `/api/approvals/${detail.approval.approvalId}/decision`,
      body: { verdict: 'reject', reason: 'The third container was not weighed.' },
    });
  });

  it('sends an approval with the approver’s reason', async () => {
    const { detail, transport, sent } = await pendingRequest();
    renderWithServices(<ApprovalDecision detail={detail} limitMinor={100_000} tool={tool} />, transport);

    fireEvent.change(reasonField(), { target: { value: 'Three containers, three fees.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]?.route).toBe('decideApproval');
    expect(sent()[0]?.params).toEqual({ approvalId: detail.approval.approvalId });
    expect(sent()[0]?.body).toEqual({ verdict: 'approve', reason: 'Three containers, three fees.' });
  });

  it('approves without a reason, and writes none for the approver', async () => {
    const { detail, transport, sent } = await pendingRequest();
    renderWithServices(<ApprovalDecision detail={detail} limitMinor={100_000} tool={tool} />, transport);

    expect(screen.getByText(/Optional when you approve/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(sent()).toHaveLength(1));
    // The contract's default: an empty reason means none.
    expect(sent()[0]?.body).toEqual({ verdict: 'approve', reason: '' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the evidence the request rests on when the approver opens it', async () => {
    const { detail, transport } = await pendingRequest();
    renderWithServices(<ApprovalDecision detail={detail} limitMinor={100_000} tool={tool} />, transport);

    const summary = screen.getByText('2 records this request rests on');
    const details = summary.closest('details');
    if (details === null) {
      throw new Error('The evidence is not in a disclosure.');
    }
    details.open = true;
    fireEvent(details, new Event('toggle'));
    expect(await screen.findByText(/terminal weighbridge/)).toBeTruthy();
  });

  it('warns when the amount is above the approver’s limit', async () => {
    const { detail, transport } = await pendingRequest();
    renderWithServices(<ApprovalDecision detail={detail} limitMinor={10_000} tool={tool} />, transport);
    expect(screen.getByText(/above your approval limit/)).toBeTruthy();
  });

  it('offers no decision to a person who may not decide, and says why', async () => {
    const { detail, transport, sent } = await pendingRequest();
    renderWithServices(
      <ApprovalDecision
        detail={{ ...detail, canDecide: false, cannotDecideReason: 'You wrote the workflow that asks.' }}
        limitMinor={100_000}
        tool={tool}
      />,
      transport,
    );
    expect(screen.getByText('You wrote the workflow that asks.')).toBeTruthy();
    const approve = screen.getByRole('button', { name: 'Approve' });
    expect(approve.hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Reject' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(approve);
    expect(sent()).toHaveLength(0);
  });

  it('shows the decision instead of the buttons once the request is decided', async () => {
    const workspace = fixtureWorkspace();
    // Yesterday's completed run: its approver wrote a reason.
    const { runs } = await workspace.api.call('listRuns', { query: { status: 'completed' } });
    const { approvals } = await workspace.api.call('listApprovals', { query: { state: 'approved' } });
    const approvalId = approvals.find((approval) => approval.runId === runs[0]?.runId)?.approvalId;
    if (approvalId === undefined) {
      throw new Error('The fixtures hold no decided approval.');
    }
    const detail = await workspace.api.call('getApproval', { params: { approvalId } });
    renderWithServices(
      <ApprovalDecision detail={detail} limitMinor={100_000} tool={tool} />,
      workspace.transport,
    );
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.getByText(/Matches the weighbridge readings/)).toBeTruthy();
    // Said once, by the stamp; and what was asked is history now.
    expect(screen.getAllByText('Approved')).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'The decision' })).toBeTruthy();
    expect(screen.getByText(/The workflow asked to call/)).toBeTruthy();
    expect(screen.queryByText(/The workflow will call/)).toBeNull();
  });
});
