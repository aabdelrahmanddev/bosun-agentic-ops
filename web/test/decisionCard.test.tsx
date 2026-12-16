import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DecisionCard } from '../src/screens/run/DecisionCard.tsx';
import type { DecisionItem } from '../src/screens/run/logModel.ts';

const allowed: DecisionItem = {
  type: 'decision',
  seq: 21,
  time: '2026-12-13T09:00:21.000Z',
  effect: 'allowed',
  tool: 'tms___postCharge',
  stepId: 'post-fees',
  itemKey: 'BXFU8775537',
  caller: 'Called by a deterministic step',
  outcome: 'The system did it.',
  uncertain: false,
  write: true,
  latencyMs: 226,
  rule: 'A step may post a re-weigh fee of up to €250 per call',
  reason: undefined,
  policy: undefined,
};

const blocked: DecisionItem = {
  ...allowed,
  seq: 27,
  effect: 'blocked',
  itemKey: 'BXFU9066937',
  caller: 'Requested by a deterministic step',
  outcome: 'Stopped at the gateway; the system was not called.',
  rule: 'Fees in one run may total up to €500 without approval.',
  reason: "This fee would bring the run's total to €540.00. The limit without approval is €500.00.",
};

describe('DecisionCard', () => {
  it('shows Blocked and Outcome unknown together on a denied resend of an open write (D-036)', () => {
    const resend: DecisionItem = {
      ...allowed,
      effect: 'blocked',
      tool: 'tms___postCharge',
      outcome:
        'This attempt was not sent, but an earlier one may have landed. The run settles the write from the ledger or waits for an operator; it is never sent again blind.',
      uncertain: true,
      write: true,
      rule: undefined,
      reason:
        'The gateway denied this resend. An earlier attempt may have landed, so the outcome of the write stays open.',
    };
    render(<DecisionCard decision={resend} />);
    expect(screen.getByText('Blocked')).toBeTruthy();
    expect(screen.getByText('Outcome unknown')).toBeTruthy();
    expect(screen.queryByText('Allowed')).toBeNull();
    expect(screen.getByText(/This attempt was not sent, but an earlier one may have landed/)).toBeTruthy();
    expect(
      screen.getByText(/An earlier attempt may have landed, so the outcome of the write stays open/),
    ).toBeTruthy();
    // It is not dressed as an allowed call.
    expect(screen.queryByText(/^Allowed by policy/)).toBeNull();
  });

  it('says the outcome is unknown first when a read got no answer, and that it can be repeated', () => {
    const lookup: DecisionItem = {
      ...allowed,
      tool: 'tms___findChange',
      outcome: 'No answer came back. A lookup changes nothing, so it can be repeated safely.',
      uncertain: true,
      write: false,
      rule: 'Agents and steps may read from connected systems',
    };
    render(<DecisionCard decision={lookup} />);
    expect(screen.getByText('Outcome unknown')).toBeTruthy();
    expect(screen.queryByText('Allowed')).toBeNull();
    expect(screen.getByText(/can be repeated safely/)).toBeTruthy();
    expect(screen.queryByText(/retried blind/)).toBeNull();
    expect(
      screen.getByText('Allowed by policy. Agents and steps may read from connected systems'),
    ).toBeTruthy();
  });

  it('says Allowed in words, with the tool, the item and the rule in plain language', () => {
    render(<DecisionCard decision={allowed} />);
    expect(screen.getByText('Allowed')).toBeTruthy();
    expect(screen.queryByText('Blocked')).toBeNull();
    expect(screen.getByRole('heading', { level: 3 }).textContent).toBe('Post charge · BXFU8775537');
    expect(screen.getByText('A step may post a re-weigh fee of up to €250 per call')).toBeTruthy();
    expect(screen.getByText(/Called by a deterministic step · The system did it\./)).toBeTruthy();
  });

  it('says Blocked in words, with the rule and why it applied to this call', () => {
    render(<DecisionCard decision={blocked} />);
    expect(screen.getByText('Blocked')).toBeTruthy();
    expect(screen.queryByText('Allowed')).toBeNull();
    expect(screen.getByText('Fees in one run may total up to €500 without approval.')).toBeTruthy();
    expect(screen.getByText(/would bring the run's total to €540\.00/)).toBeTruthy();
    // A blocked call was requested, never made: the meta line does not say "Called by".
    expect(
      screen.getByText(
        /Requested by a deterministic step · Stopped at the gateway; the system was not called\./,
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Called by/)).toBeNull();
  });

  it('puts the exact policy one click away', () => {
    const onShowPolicy = vi.fn();
    render(<DecisionCard decision={blocked} onShowPolicy={onShowPolicy} />);
    fireEvent.click(screen.getByRole('button', { name: 'See the policy' }));
    expect(onShowPolicy).toHaveBeenCalledTimes(1);
  });

  it('offers no policy link and says so while the decision record has not arrived', () => {
    render(<DecisionCard decision={{ ...blocked, rule: undefined, reason: undefined }} />);
    expect(screen.queryByRole('button', { name: 'See the policy' })).toBeNull();
    expect(screen.getByText(/The rule that decided appears here within a minute/)).toBeTruthy();
  });
});
