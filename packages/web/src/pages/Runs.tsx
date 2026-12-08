import { useCallback, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { get } from '../api';
import { Empty, ErrorBox, Status, fmtDate, fmtUsd, useAsync, usePoll } from '../components/ui';

export function Runs() {
  const nav = useNavigate();
  const [status, setStatus] = useState('');
  const runs = useAsync(() => get(`/api/runs${status ? `?status=${status}` : ''}`), [status]);
  const reload = useCallback(() => void runs.reload(), [runs.reload]);
  usePoll(reload, true, 3000);
  return (
    <div>
      <div className="page-head">
        <h1>Runs</h1>
        <span className="spacer" />
        <select value={status} onChange={(e) => setStatus(e.target.value)} style={{ width: 180 }}>
          <option value="">All statuses</option>
          {['queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled'].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </div>
      <ErrorBox error={runs.error} />
      {runs.data?.length === 0 ? (
        <Empty>No runs yet. Start one from a workflow (Test run) or from Demo tools.</Empty>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Run</th>
              <th>Workflow</th>
              <th>Status</th>
              <th>Trigger</th>
              <th>Cost</th>
              <th>Started</th>
              <th>Completed</th>
            </tr>
          </thead>
          <tbody>
            {(runs.data ?? []).map((r: any) => (
              <tr key={r.id} className="clickable" onClick={() => nav(`/runs/${r.id}`)}>
                <td className="mono small">
                  {r.id.slice(0, 8)} {r.parentRunId && <span className="badge">child</span>}
                </td>
                <td>
                  {r.workflowName} <span className="badge">{r.version ? `v${r.version}` : 'draft'}</span> {r.isTest && <span className="badge warn">test</span>}
                </td>
                <td>
                  <Status s={r.status} />
                  {r.error && <div className="small" style={{ color: 'var(--bad)' }}>{r.error.code}: {String(r.error.message).slice(0, 80)}</div>}
                </td>
                <td>{r.triggerType}</td>
                <td>{fmtUsd(r.costUsd)}</td>
                <td className="small">{fmtDate(r.createdAt)}</td>
                <td className="small">{fmtDate(r.completedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
