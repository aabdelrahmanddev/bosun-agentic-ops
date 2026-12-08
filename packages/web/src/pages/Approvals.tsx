import { useCallback, useState } from 'react';
import { Link } from 'react-router-dom';
import { get, post } from '../api';
import { Empty, ErrorBox, Json, Status, Tabs, fmtDate, useAsync, usePoll } from '../components/ui';
import { useSession } from '../state';

/** Approvals inbox. Approvers see exactly what will happen (frozen action) and why it was routed to them. */
export function Approvals() {
  const { can, me } = useSession();
  const [tab, setTab] = useState<'pending' | 'all'>('pending');
  const list = useAsync(() => get(`/api/approvals${tab === 'pending' ? '?status=pending' : ''}`), [tab]);
  const reload = useCallback(() => void list.reload(), [list.reload]);
  usePoll(reload, tab === 'pending', 3000);
  const [reason, setReason] = useState<Record<string, string>>({});
  const [error, setError] = useState<unknown>();
  const decide = async (id: string, decision: 'approved' | 'rejected') => {
    setError(undefined);
    try {
      await post(`/api/approvals/${id}/decision`, { decision, reason: reason[id] });
      await list.reload();
    } catch (e) {
      setError(e);
    }
  };
  const limit = me?.principal.attributes.approvalLimitCents as number | undefined;
  return (
    <div>
      <div className="page-head">
        <h1>Approvals</h1>
        {limit !== undefined && <span className="badge info">Your approval limit: EUR {(limit / 100).toLocaleString()}</span>}
      </div>
      <Tabs value={tab} onChange={setTab} tabs={[['pending', 'Pending'], ['all', 'History']]} />
      <ErrorBox error={error ?? list.error} />
      {list.data?.length === 0 && <Empty>{tab === 'pending' ? 'Nothing waiting for a decision.' : 'No approvals yet.'}</Empty>}
      <div className="stack">
        {(list.data ?? []).map((a: any) => (
          <div key={a.id} className="card stack">
            <div className="row">
              <strong>{a.title}</strong>
              <Status s={a.status} />
              <span className="badge">{a.kind === 'policy_gate' ? 'policy gate' : 'workflow step'}</span>
              <span className="badge">requested by {a.requestedByType}</span>
              {a.requiredRole && <span className="badge">role: {a.requiredRole}</span>}
              <span className="spacer" style={{ flex: 1 }} />
              <span className="small muted">{fmtDate(a.createdAt)} · expires {fmtDate(a.expiresAt)}</span>
            </div>
            {a.summary && (
              <div className="stack">
                {String(a.requestedByType).toLowerCase() === 'agent' && (
                  <span className="small muted">Summary written by the requesting agent (model-generated, unverified): decide on the exact action below.</span>
                )}
                <div style={{ whiteSpace: 'pre-wrap' }}>{a.summary}</div>
              </div>
            )}
            <div className="grid2">
              <div>
                <h3>{a.kind === 'policy_gate' ? 'Exact action that will run' : 'Details'}</h3>
                <Json value={a.kind === 'policy_gate' ? { tool: a.context?.toolRef, risk: a.context?.risk, input: a.context?.input } : a.context} max={240} />
              </div>
              <div className="stack">
                {a.runId && (
                  <div className="small">
                    Run: <Link to={`/runs/${a.runId}`}>{a.workflowName ?? a.runId.slice(0, 8)}</Link> {a.nodeId && <code>{a.nodeId}</code>}
                  </div>
                )}
                {a.decision?.reasons?.length > 0 && (
                  <div className="small">
                    Why: <span className="muted">{a.decision.reasons.join('; ')}</span>
                  </div>
                )}
                {a.status === 'pending' && can('approval:decide') ? (
                  <>
                    <textarea placeholder="Reason (recorded in the audit trail)" value={reason[a.id] ?? ''} onChange={(e) => setReason({ ...reason, [a.id]: e.target.value })} style={{ minHeight: 60 }} />
                    <div className="row">
                      <button className="primary" onClick={() => decide(a.id, 'approved')}>
                        Approve
                      </button>
                      <button className="danger" onClick={() => decide(a.id, 'rejected')}>
                        Reject
                      </button>
                    </div>
                  </>
                ) : (
                  a.decidedAt && (
                    <div className="small">
                      Decided {fmtDate(a.decidedAt)} {a.decisionReason && <>— “{a.decisionReason}”</>}
                    </div>
                  )
                )}
                {a.executionResult && (
                  <details>
                    <summary className="small">Execution result</summary>
                    <Json value={a.executionResult} max={200} />
                  </details>
                )}
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
