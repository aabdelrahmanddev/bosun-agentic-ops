import { Link } from 'react-router';
import { useRoute } from '../../api/hooks.ts';
import { useHandlesOperatorRequests } from '../../app/roles.ts';
import { formatDateTime } from '../../ui/format.ts';
import { Stamp } from '../../ui/Stamp.tsx';
import { Async, EmptyState, Skeleton } from '../../ui/States.tsx';
import { Table } from '../../ui/Table.tsx';
import { PARK_WORDS, REQUEST_STAMP, requestCall } from './operatorWords.ts';

/** A run parked by someone else's trigger should appear without a reload. */
const LIST_REFRESH_MS = 5000;

/**
 * Runs parked for an operator, on the Run screen of the people who answer them (owners and operators). Open
 * requests first; the decided and replaced ones are kept under a disclosure, out of the way.
 */
export function OperatorRequests() {
  const handles = useHandlesOperatorRequests();
  const requests = useRoute('listOperatorRequests', handles === true ? {} : null, {
    refetchMs: LIST_REFRESH_MS,
  });
  if (handles !== true) {
    return null;
  }

  return (
    <section className="section" aria-labelledby="operator-title">
      <h2 className="section-title" id="operator-title">
        Parked for an operator
      </h2>
      <Async query={requests} what="The operator requests" skeleton={<Skeleton lines={2} />}>
        {(data) => {
          const open = data.requests.filter((request) => request.state === 'open');
          const earlier = data.requests.filter((request) => request.state !== 'open');
          return (
            <>
              {open.length === 0 ? (
                <EmptyState title="No run is waiting for an operator">
                  When the platform cannot establish whether a write was made, or a blocked step asks for a
                  person, the run waits here until you retry, continue or abandon it.
                </EmptyState>
              ) : (
                <Table
                  caption="Runs waiting for an operator, newest first"
                  rows={open}
                  rowKey={(request) => request.requestId}
                  columns={[
                    {
                      header: 'Call',
                      cell: (request) => (
                        <Link to={`/run/operator/${request.requestId}`}>
                          <strong>{requestCall(request)}</strong>
                        </Link>
                      ),
                    },
                    { header: 'Why it waits', cell: (request) => PARK_WORDS[request.reason].plain },
                    {
                      header: 'State',
                      cell: (request) => (
                        <Stamp
                          kind={REQUEST_STAMP[request.state].kind}
                          label={REQUEST_STAMP[request.state].word}
                        />
                      ),
                    },
                    { header: 'Waiting since', cell: (request) => formatDateTime(request.requestedAt) },
                  ]}
                />
              )}
              {earlier.length === 0 ? null : (
                <details className="more">
                  <summary>
                    {earlier.length === 1
                      ? '1 earlier request, decided or replaced'
                      : `${earlier.length} earlier requests, decided or replaced`}
                  </summary>
                  <Table
                    caption="Earlier operator requests"
                    rows={earlier}
                    rowKey={(request) => request.requestId}
                    columns={[
                      {
                        header: 'Call',
                        cell: (request) => (
                          <Link to={`/run/operator/${request.requestId}`}>{requestCall(request)}</Link>
                        ),
                      },
                      {
                        header: 'State',
                        cell: (request) => (
                          <Stamp
                            kind={REQUEST_STAMP[request.state].kind}
                            label={REQUEST_STAMP[request.state].word}
                          />
                        ),
                      },
                      { header: 'Asked', cell: (request) => formatDateTime(request.requestedAt) },
                    ]}
                  />
                </details>
              )}
            </>
          );
        }}
      </Async>
    </section>
  );
}
