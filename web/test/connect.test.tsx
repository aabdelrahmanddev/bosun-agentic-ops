import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Transport, TransportRequest } from '../src/api/transport.ts';
import { ConnectScreen } from '../src/screens/connect/ConnectScreen.tsx';
import { PENDING_CONSENT_KEY, rememberConsent } from '../src/screens/connect/catalogue.ts';
import { fixtureWorkspace } from './fixtureClock.ts';
import { renderWithServices } from './harness.tsx';

/** The fixture workspace behind a wrapper that records every request. */
function recorded(transport: Transport) {
  const requests: TransportRequest[] = [];
  return {
    requests,
    transport: {
      request: (request: TransportRequest) => {
        requests.push(request);
        return transport.request(request);
      },
    } satisfies Transport,
  };
}

describe('the Connect screen', () => {
  afterEach(() => window.sessionStorage.clear());

  it('creates the connection again on the way back from the consent page, which connects it', async () => {
    const workspace = fixtureWorkspace();
    const pending = { environment: 'test' as const, connector: 'slack', displayName: 'Slack (sales)' };
    // Before the redirect: the connection exists and waits for consent.
    const first = await workspace.api.call('createConnection', { body: pending });
    expect(first.connection.status).toBe('pending');
    rememberConsent(window.sessionStorage, pending);

    const { transport, requests } = recorded(workspace.transport);
    renderWithServices(<ConnectScreen />, transport, '/connect');

    await waitFor(() =>
      expect(requests.filter((request) => request.route === 'createConnection')).toHaveLength(1),
    );
    expect(requests.find((request) => request.route === 'createConnection')?.body).toEqual(pending);
    expect(window.sessionStorage.getItem(PENDING_CONSENT_KEY)).toBeNull();
    expect(await screen.findByText('Slack (sales) is connected.')).toBeTruthy();
  });

  it('creates nothing when no consent is pending', async () => {
    const { transport, requests } = recorded(fixtureWorkspace().transport);
    renderWithServices(<ConnectScreen />, transport, '/connect');
    expect(await screen.findByText('Transport management system')).toBeTruthy();
    expect(requests.some((request) => request.route === 'createConnection')).toBe(false);
  });

  it('never says a secret is stored for an AWS role, and dates every card', async () => {
    renderWithServices(<ConnectScreen />, fixtureWorkspace().transport, '/connect');
    const sources = await screen.findByRole('heading', { name: 'Procedures and contracts' });
    const card = sources.closest('section');
    if (card === null) {
      throw new Error('The source has no card.');
    }
    expect(within(card).getByText('An AWS role; no stored secret')).toBeTruthy();
    expect(within(card).queryByText(/in the vault/)).toBeNull();
    expect(within(card).getByText('Last sync')).toBeTruthy();
    // A tool target is not synced; it says since when it is connected instead of leaving the date out.
    const slack = screen.getByRole('heading', { name: 'Slack' }).closest('section');
    expect(slack === null ? null : within(slack).getByText('Connected since')).toBeTruthy();
  });

  it('shows how many documents and tables each source holds', async () => {
    renderWithServices(<ConnectScreen />, fixtureWorkspace().transport, '/connect');
    expect(await screen.findByText('14 documents')).toBeTruthy();
    expect(screen.getByText('6 tables')).toBeTruthy();
  });
});
