import type { ApprovalRequest, ApprovalState } from '@bosun/contracts';
import { Link } from 'react-router';
import { useRoute } from '../../api/hooks.ts';
import { useHandlesOperatorRequests } from '../../app/roles.ts';
import { buttonClass } from '../../ui/Button.tsx';
import { Card } from '../../ui/Card.tsx';
import { formatDateTime, roleLabel } from '../../ui/format.ts';
import { Page } from '../../ui/Page.tsx';
import { Stamp, type StampKind } from '../../ui/Stamp.tsx';
import { Async, EmptyState, Skeleton } from '../../ui/States.tsx';
import { Table } from '../../ui/Table.tsx';

export const APPROVAL_STAMP: Record<ApprovalState, { kind: StampKind; word: string }> = {
  pending: { kind: 'waiting', word: 'Waiting' },
  escalated: { kind: 'waiting', word: 'Escalated' },
  approved: { kind: 'allowed', word: 'Approved' },
  rejected: { kind: 'blocked', word: 'Rejected' },
  expired: { kind: 'blocked', word: 'Expired' },
};

const isOpen = (approval: ApprovalRequest) => approval.state === 'pending' || approval.state === 'escalated';

/** The inbox refreshes by itself: a request raised by someone else's run should appear without a reload. */
const INBOX_REFRESH_MS = 5000;

/**
 * A run can also wait for an operator, and those requests live on the Run screen. An empty inbox says so to
 * the people who answer them, so "nothing waiting" here is not read as nothing waiting anywhere.
 */
function ParkedForOperator() {
  const handles = useHandlesOperatorRequests();
  const open = useRoute('listOperatorRequests', handles === true ? { query: { state: 'open' } } : null);
  const count = open.data?.requests.length ?? 0;
  if (count === 0) {
    return null;
  }
  return (
    <Link to="/run">
      {count === 1 ? 'One run is' : `${count} runs are`} waiting for an operator on the Run screen
    </Link>
  );
}

/**
 * The inbox names each request by its summary, which states the amount whenever there is one (the executor
 * writes it from the same amount), so the amount is not repeated beside it. It is on the request itself, beside
 * the approver's limit.
 */
export function ApprovalsInbox() {
  const approvals = useRoute('listApprovals', {}, { refetchMs: INBOX_REFRESH_MS });

  return (
    <Page
      title="Approvals"
      lead="Requests from runs that need a person. Each one is a single decision about one exact action."
    >
      <Async query={approvals} what="The approval requests" skeleton={<Skeleton block />}>
        {(data) => {
          const waiting = data.approvals.filter(isOpen);
          const decided = data.approvals.filter((approval) => !isOpen(approval));
          return (
            <>
              {waiting.length === 0 ? (
                <EmptyState title="No approval is waiting for you" action={<ParkedForOperator />}>
                  When a run reaches something policy does not allow by itself, the request appears here with
                  the exact action, the reason and the evidence.
                </EmptyState>
              ) : (
                <div className="stack">
                  {waiting.map((approval) => (
                    <Card
                      key={approval.approvalId}
                      tone="warn"
                      title={approval.summary}
                      aside={
                        <Stamp
                          kind="waiting"
                          label={`${APPROVAL_STAMP[approval.state].word} for ${roleLabel(approval.requiredRole)}`}
                        />
                      }
                    >
                      <p>{approval.reason}</p>
                      <p className="small soft">
                        Asked {formatDateTime(approval.createdAt)} · expires{' '}
                        {formatDateTime(approval.expiresAt)}
                      </p>
                      <div>
                        <Link to={`/approvals/${approval.approvalId}`} className={buttonClass('primary')}>
                          Review and decide
                        </Link>
                      </div>
                    </Card>
                  ))}
                </div>
              )}

              {decided.length === 0 ? null : (
                <section className="section" aria-labelledby="decided-title">
                  <h2 className="section-title" id="decided-title">
                    Decided
                  </h2>
                  <Table
                    caption="Requests that were decided or expired"
                    rows={decided}
                    rowKey={(approval) => approval.approvalId}
                    columns={[
                      {
                        header: 'Request',
                        cell: (approval) => (
                          <Link to={`/approvals/${approval.approvalId}`}>{approval.summary}</Link>
                        ),
                      },
                      {
                        header: 'Outcome',
                        cell: (approval) => (
                          <Stamp
                            kind={APPROVAL_STAMP[approval.state].kind}
                            label={APPROVAL_STAMP[approval.state].word}
                          />
                        ),
                      },
                      { header: 'Asked', cell: (approval) => formatDateTime(approval.createdAt) },
                    ]}
                  />
                </section>
              )}
            </>
          );
        }}
      </Async>
    </Page>
  );
}
