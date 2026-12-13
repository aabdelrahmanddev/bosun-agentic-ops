import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Transport, TransportRequest } from '../src/api/transport.ts';
import { OperatorDecision, OperatorRequestScreen } from '../src/screens/run/OperatorRequestScreen.tsx';
import { OperatorRequests } from '../src/screens/run/OperatorRequests.tsx';
import { RunLogScreen } from '../src/screens/run/RunLogScreen.tsx';
import { fixtureWorkspace } from './fixtureClock.ts';
import { recordingTransport, renderWithServices } from './harness.tsx';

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

/** The seeded operator requests, one per state, and their details. */
async function seeded() {
  const workspace = fixtureWorkspace();
  const { requests } = await workspace.api.call('listOperatorRequests');
  const byState = async (state: 'open' | 'decided' | 'superseded') => {
    const found = requests.find((request) => request.state === state);
    if (found === undefined) {
      throw new Error(`The fixtures hold no ${state} operator request.`);
    }
    return {
      summary: found,
      detail: await workspace.api.call('getOperatorRequest', { params: { requestId: found.requestId } }),
    };
  };
  return { workspace, byState };
}

const sent = (requests: readonly TransportRequest[]) =>
  requests.filter((request) => request.route === 'decideOperatorRequest');

describe('the operator decision screen', () => {
  it('says what the run tried and why it is parked, and offers three equal choices with none chosen', async () => {
    const { workspace, byState } = await seeded();
    const { detail } = await byState('open');
    renderWithServices(<OperatorDecision detail={detail} />, workspace.transport);

    expect(screen.getByRole('heading', { name: 'What the run tried' })).toBeTruthy();
    expect(screen.getByText(/the run called/)).toBeTruthy();
    expect(screen.getByText(/no answer came back/)).toBeTruthy();
    const options = screen.getAllByRole('radio');
    expect(options.map((option) => option.closest('label')?.querySelector('strong')?.textContent)).toEqual([
      'Retry',
      'Continue',
      'Abandon',
    ]);
    expect(options.every((option) => !(option as HTMLInputElement).checked)).toBe(true);
    // Each choice says what it does.
    expect(screen.getByText('Send the call again, through the gateway with every check.')).toBeTruthy();
    expect(screen.getByText('Treat the change as made and go on with the next step.')).toBeTruthy();
    expect(screen.getByText(/Fail this step and the run/)).toBeTruthy();
    // One action records whichever choice was made; no choice is a primary button of its own.
    expect(screen.queryByRole('button', { name: /Retry|Continue|Abandon/ })).toBeNull();
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Record the decision',
    ]);
  });

  it('records nothing until a choice is made and a reason is written', async () => {
    const { workspace, byState } = await seeded();
    const { detail } = await byState('open');
    const { transport, requests } = recorded(workspace.transport);
    renderWithServices(<OperatorDecision detail={detail} />, transport);

    fireEvent.click(screen.getByRole('button', { name: 'Record the decision' }));
    expect(await screen.findByText('Choose what happens to the run.')).toBeTruthy();
    expect(screen.getByText(/Say why\. The reason is kept/)).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: /Continue/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Record the decision' }));
    await waitFor(() => expect(screen.queryByText('Choose what happens to the run.')).toBeNull());
    expect(screen.getByText(/Say why\. The reason is kept/)).toBeTruthy();
    expect(sent(requests)).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('Your reason'), {
      target: { value: '  The TMS shows 7,020 kg: the change landed.  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Record the decision' }));
    await waitFor(() => expect(sent(requests)).toHaveLength(1));
    expect(sent(requests)[0]?.body).toEqual({
      decision: 'continue',
      reason: 'The TMS shows 7,020 kg: the change landed.',
    });
    expect(await screen.findByText('Recorded. The run goes on with the next step.')).toBeTruthy();
  });

  it('shows a decided request with its decision, its reason and who made it, and no choice', async () => {
    const { workspace, byState } = await seeded();
    const { detail } = await byState('decided');
    renderWithServices(<OperatorDecision detail={detail} />, workspace.transport);

    expect(screen.getByRole('heading', { name: 'Decided: Abandon' })).toBeTruthy();
    expect(screen.getByText(/carrier is re-weighing it/)).toBeTruthy();
    expect(await screen.findByText(/By Ben Larsen on/)).toBeTruthy();
    expect(screen.queryAllByRole('radio')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Record the decision' })).toBeNull();
  });

  it('shows a replaced request as replaced, and points to the request that took its place', async () => {
    const { workspace, byState } = await seeded();
    const { detail } = await byState('superseded');
    const open = await byState('open');
    renderWithServices(<OperatorDecision detail={detail} replacement={open.summary} />, workspace.transport);

    expect(screen.getByRole('heading', { name: 'Replaced by a later request' })).toBeTruthy();
    expect(screen.getByText(/decide that one instead/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to the current request' }).getAttribute('href')).toBe(
      `/run/operator/${open.summary.requestId}`,
    );
    expect(screen.queryAllByRole('radio')).toHaveLength(0);
  });

  it('finds the current request for a replaced one on the screen itself', async () => {
    const { workspace, byState } = await seeded();
    const replaced = await byState('superseded');
    const open = await byState('open');
    renderWithServices(
      <Routes>
        <Route path="/run/operator/:requestId" element={<OperatorRequestScreen />} />
      </Routes>,
      workspace.transport,
      `/run/operator/${replaced.summary.requestId}`,
    );
    const link = await screen.findByRole('link', { name: 'Go to the current request' });
    expect(link.getAttribute('href')).toBe(`/run/operator/${open.summary.requestId}`);
  });
});

describe('the operator requests on the Run screen', () => {
  it('lists the open request, keeps the decided and replaced ones under a disclosure', async () => {
    renderWithServices(<OperatorRequests />, fixtureWorkspace().transport);
    const table = await screen.findByRole('table', { name: 'Runs waiting for an operator, newest first' });
    expect(within(table).getAllByRole('row')).toHaveLength(2);
    expect(within(table).getByText('Outcome unknown')).toBeTruthy();
    expect(screen.getByText('2 earlier requests, decided or replaced')).toBeTruthy();
  });

  it('says so when no run is waiting', async () => {
    const workspace = fixtureWorkspace();
    const me = await workspace.api.call('me');
    const { transport } = recordingTransport({ me, listOperatorRequests: { requests: [] } });
    renderWithServices(<OperatorRequests />, transport);
    expect(await screen.findByText('No run is waiting for an operator')).toBeTruthy();
  });

  it('are neither shown nor asked for when the person is not an owner or an operator', async () => {
    const workspace = fixtureWorkspace();
    const me = await workspace.api.call('me');
    const approverOnly = { ...me, membership: { ...me.membership, roles: ['expert', 'ops-approver'] } };
    const { transport, requests } = recordingTransport({ me: approverOnly });
    renderWithServices(
      <>
        <OperatorRequests />
        <Routes>
          <Route path="/run/operator/:requestId" element={<OperatorRequestScreen />} />
        </Routes>
      </>,
      transport,
      '/run/operator/opr_01JF5000000000000000000003',
    );
    expect(await screen.findByText('Operator requests are for operators and owners.')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Parked for an operator' })).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(
      requests.some(
        (request) => request.route === 'listOperatorRequests' || request.route === 'getOperatorRequest',
      ),
    ).toBe(false);
  });
});

describe('the run log of a run parked for an operator', () => {
  // jsdom lays nothing out: the log's follow-the-end scrolling has nothing to do here.
  beforeEach(() => {
    Element.prototype.scrollIntoView = () => undefined;
    window.matchMedia = (query: string) =>
      ({
        matches: false,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList;
  });

  it('asks only for its own run’s open request, and links to it', async () => {
    const { workspace, byState } = await seeded();
    const open = await byState('open');
    const { transport, requests } = recorded(workspace.transport);
    renderWithServices(
      <Routes>
        <Route path="/run/:runId" element={<RunLogScreen />} />
      </Routes>,
      transport,
      `/run/${open.summary.runId}`,
    );
    const link = await screen.findByRole('link', { name: 'Review and decide' }, { timeout: 5000 });
    expect(link.getAttribute('href')).toBe(`/run/operator/${open.summary.requestId}`);
    const asked = requests.filter((request) => request.route === 'listOperatorRequests');
    expect(asked.length).toBeGreaterThan(0);
    expect(
      asked.every((request) => request.query.runId === open.summary.runId && request.query.state === 'open'),
    ).toBe(true);
  });
});
