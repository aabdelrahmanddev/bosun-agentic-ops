import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ApprovalsInbox } from '../src/screens/approvals/ApprovalsInbox.tsx';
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

describe('the list of runs', () => {
  it('tells runs of one workflow apart, under a heading, and names what a parked run waits for', async () => {
    const workspace = fixtureWorkspace();
    renderWithServices(<RunsScreen />, workspace.transport, '/run');
    const heading = await screen.findByRole('heading', { name: 'Runs', level: 2 });
    const table = await screen.findByRole('table', { name: 'Runs, newest first' });
    const links = await within(table).findAllByRole('link');
    expect(heading).toBeTruthy();
    const names = links.map((link) => link.getAttribute('aria-label'));
    expect(new Set(names).size).toBe(links.length);
    expect(names.every((name) => name?.startsWith('manifest-discrepancy@2, run '))).toBe(true);
    // The parked seeded run waits for an operator; the name says so rather than "a person".
    expect(await within(table).findByText('Waiting for an operator')).toBeTruthy();
  });

  it('points an empty approvals inbox to the runs waiting for an operator', async () => {
    renderWithServices(<ApprovalsInbox />, fixtureWorkspace().transport, '/approvals');
    expect(await screen.findByText('No approval is waiting for you')).toBeTruthy();
    const link = await screen.findByRole('link', { name: /One run is waiting for an operator/ });
    expect(link.getAttribute('href')).toBe('/run');
  });
});
