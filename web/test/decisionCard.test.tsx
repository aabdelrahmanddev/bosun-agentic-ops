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
  itemKey: 'MSKU1234565',
  caller: 'Called by a deterministic step',
  outcome: 'The system did it.',
  uncertain: false,
  latencyMs: 226,
  rule: 'A step may post a re-weigh fee of up to €250 per call',
  reason: undefined,
  policy: undefined,
};

const blocked: DecisionItem = {
  ...allowed,
  seq: 27,
  effect: 'blocked',
  itemKey: 'TCLU7719340',
  outcome: 'The system was not called.',
  rule: 'Fees in one run may total up to €500 without approval.',
  reason: "This fee would bring the run's total to €540.00. The limit without approval is €500.00.",
};

describe('DecisionCard', () => {
  it('says Allowed in words, with the tool, the item and the rule in plain language', () => {
    render(<DecisionCard decision={allowed} />);
    expect(screen.getByText('Allowed')).toBeTruthy();
    expect(screen.queryByText('Blocked')).toBeNull();
    expect(screen.getByRole('heading', { level: 3 }).textContent).toBe('Post charge · MSKU1234565');
    expect(screen.getByText('A step may post a re-weigh fee of up to €250 per call')).toBeTruthy();
    expect(screen.getByText(/Called by a deterministic step · The system did it\./)).toBeTruthy();
  });

  it('says Blocked in words, with the rule and why it applied to this call', () => {
    render(<DecisionCard decision={blocked} />);
    expect(screen.getByText('Blocked')).toBeTruthy();
    expect(screen.queryByText('Allowed')).toBeNull();
    expect(screen.getByText('Fees in one run may total up to €500 without approval.')).toBeTruthy();
    expect(screen.getByText(/would bring the run's total to €540\.00/)).toBeTruthy();
    expect(screen.getByText(/The system was not called\./)).toBeTruthy();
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
