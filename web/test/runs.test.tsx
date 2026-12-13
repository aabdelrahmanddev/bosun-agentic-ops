import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { RunsScreen } from '../src/screens/run/RunsScreen.tsx';
import { fixtureWorkspace } from './fixtureClock.ts';
import { renderWithServices } from './harness.tsx';

describe('starting a run by hand', () => {
  it('offers the sample payload the trigger builds from its schema, and keeps what the person types', async () => {
    const workspace = fixtureWorkspace();
    const trigger = await workspace.api.call('getWorkflowTrigger', {
      params: { name: 'manifest-discrepancy' },
      query: { environment: 'test' },
    });
    renderWithServices(<RunsScreen />, workspace.transport, '/run');

    const start = await screen.findByRole('button', { name: 'Start a run' });
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);
    const input = (await screen.findByLabelText('What the trigger would send')) as HTMLTextAreaElement;
    await waitFor(() => expect(input.value).not.toBe(''));
    expect(JSON.parse(input.value)).toEqual(trigger.samplePayload);
    expect(screen.getByText(/A sample built from the trigger's schema/)).toBeTruthy();

    fireEvent.change(input, { target: { value: '{ "shipmentRef": "HF-SEA-10024" }' } });
    expect(input.value).toBe('{ "shipmentRef": "HF-SEA-10024" }');
    expect(screen.getByText(/Your data, as JSON/)).toBeTruthy();
  });
});
