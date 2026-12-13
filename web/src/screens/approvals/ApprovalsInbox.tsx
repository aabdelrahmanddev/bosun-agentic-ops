import type { ApprovalRequest, ApprovalState } from '@bosun/contracts';
import { Link } from 'react-router';
import { useRoute } from '../../api/hooks.ts';
import { buttonClass } from '../../ui/Button.tsx';
import { Card } from '../../ui/Card.tsx';
import { formatDateTime, formatMoney, roleLabel } from '../../ui/format.ts';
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
                <EmptyState title="Nothing is waiting for you">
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
                        {approval.amount === undefined ? '' : `${formatMoney(approval.amount)} · `}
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
                      {
                        header: 'Amount',
                        cell: (approval) =>
                          approval.amount === undefined ? '' : formatMoney(approval.amount),
                        numeric: true,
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
