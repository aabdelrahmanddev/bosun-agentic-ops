import { DEMO_TOOL_CATALOGUE } from '@bosun/contracts';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { workflowDraft } from '../preview/fixtures/workflow.ts';
import { retryWords, StepDrawer } from '../src/screens/describe/StepDrawer.tsx';

describe('the step drawer', () => {
  it('says what makes a write safe to retry in words, as the approval screen names the fields', () => {
    const draft = workflowDraft(2, true);
    const step = draft.spec.steps.find((candidate) => candidate.id === 'post-fees');
    if (step === undefined) {
      throw new Error('The demo workflow has no post-fees step.');
    }
    render(
      <StepDrawer
        draft={draft}
        step={step}
        tools={[...DEMO_TOOL_CATALOGUE]}
        onApply={() => undefined}
        onClose={() => undefined}
      />,
    );
    const fact = screen.getByText('Safe to retry').nextElementSibling;
    expect(fact?.textContent).toBe('Yes: at most one effect per reference, container no and charge type');
  });

  it('reads a key of one or two fields, a write without a key, one never retried, and a read', () => {
    expect(retryWords({ idempotency: { mode: 'native', key: ['reference'] } })).toBe(
      'Yes: at most one effect per reference',
    );
    expect(retryWords({ idempotency: { mode: 'lookup', key: ['containerNo', 'correctedKg'] } })).toBe(
      'Yes: at most one effect per container no and corrected kg',
    );
    expect(retryWords({ idempotency: { mode: 'native' } })).toBe('Yes: at most one effect per run and step');
    expect(retryWords({ idempotency: { mode: 'none' } })).toBe('No: never retried blind');
    expect(retryWords({})).toBe('A read');
  });

  it('counts the item in a write without a key of its own in a foreach, as the platform derives its key', () => {
    // Core's key for such a write covers tenant, environment, run, step and item: one effect per item.
    expect(retryWords({ idempotency: { mode: 'native' }, foreach: '{{trigger.containers}}' })).toBe(
      'Yes: at most one effect per run, step and item',
    );
    // A key of its own already names what identifies the effect, item or not.
    expect(
      retryWords({
        idempotency: { mode: 'native', key: ['containerNo'] },
        foreach: '{{trigger.containers}}',
      }),
    ).toBe('Yes: at most one effect per container no');
    const draft = workflowDraft(2, true);
    const step = draft.spec.steps.find((candidate) => candidate.id === 'post-fees');
    if (step?.kind !== 'tool' || step.foreach === undefined || step.idempotency === undefined) {
      throw new Error('The demo workflow has no post-fees step over its containers.');
    }
    const { key: _key, ...withoutKey } = step.idempotency;
    render(
      <StepDrawer
        draft={draft}
        step={{ ...step, idempotency: withoutKey }}
        tools={[...DEMO_TOOL_CATALOGUE]}
        onApply={() => undefined}
        onClose={() => undefined}
      />,
    );
    const fact = screen.getByText('Safe to retry').nextElementSibling;
    expect(fact?.textContent).toBe('Yes: at most one effect per run, step and item');
  });
});
