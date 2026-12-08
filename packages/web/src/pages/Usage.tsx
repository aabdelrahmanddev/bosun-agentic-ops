import { useState } from 'react';
import { get } from '../api';
import { ErrorBox, Json, Tabs, fmtDate, fmtUsd, useAsync } from '../components/ui';

function Bars({ rows, label, value }: { rows: any[]; label: (r: any) => string; value: (r: any) => number }) {
  const max = Math.max(...rows.map(value), 0.000001);
  return (
    <table>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i}>
            <td style={{ width: 220 }}>{label(r)}</td>
            <td>
              <div className="bar" style={{ width: `${(value(r) / max) * 100}%` }} />
            </td>
            <td style={{ width: 110, textAlign: 'right' }}>{fmtUsd(value(r))}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Usage() {
  const [tab, setTab] = useState<'usage' | 'audit'>('usage');
  const usage = useAsync(() => get('/api/usage'));
  const audit = useAsync(() => get('/api/audit?limit=300'));
  const u = usage.data;
  return (
    <div className="stack">
      <div className="page-head">
        <h1>Usage & audit</h1>
      </div>
      <Tabs value={tab} onChange={setTab} tabs={[['usage', 'Usage and cost'], ['audit', 'Audit trail']]} />
      <ErrorBox error={usage.error ?? audit.error} />
      {tab === 'usage' && u && (
        <>
          <div className="grid3">
            <div className="card">
              <div className="small muted">Model spend ({u.month})</div>
              <h1>{fmtUsd(u.totals.costUsd)}</h1>
              <div className="small muted">budget ${u.limits?.monthlyModelBudgetUsd} / month</div>
            </div>
            <div className="card">
              <div className="small muted">Model calls / tokens</div>
              <h1>{u.totals.modelCalls}</h1>
              <div className="small muted">{Math.round(u.totals.tokens).toLocaleString()} tokens</div>
            </div>
            <div className="card">
              <div className="small muted">Runs / tool calls</div>
              <h1>{u.totals.runs} / {u.totals.toolCalls}</h1>
              <div className="small muted">limits: {u.limits?.maxConcurrentRuns} concurrent, {u.limits?.maxRunsPerMinute}/min</div>
            </div>
          </div>
          <div className="grid2">
            <div className="card">
              <h2>By model</h2>
              <Bars rows={u.byModel} label={(r) => r.model} value={(r) => r.costUsd} />
            </div>
            <div className="card">
              <h2>By agent</h2>
              <Bars rows={u.byAgent} label={(r) => r.name} value={(r) => r.costUsd} />
            </div>
            <div className="card">
              <h2>By workflow</h2>
              <Bars rows={u.byWorkflow} label={(r) => r.name} value={(r) => r.costUsd} />
            </div>
            <div className="card">
              <h2>By day</h2>
              <Bars rows={u.byDay} label={(r) => r.day} value={(r) => r.costUsd} />
            </div>
          </div>
        </>
      )}
      {tab === 'audit' && (
        <table>
          <thead>
            <tr>
              <th>When</th>
              <th>Actor</th>
              <th>Action</th>
              <th>Resource</th>
              <th>Outcome</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {(audit.data ?? []).map((e: any) => (
              <tr key={e.id}>
                <td className="small">{fmtDate(e.at)}</td>
                <td className="small">
                  {e.actorType}
                  <div className="mono muted">{String(e.actorId).slice(0, 8)}</div>
                </td>
                <td>
                  <code>{e.action}</code>
                </td>
                <td className="small">
                  {e.resourceType} <span className="mono muted">{String(e.resourceId ?? '').slice(0, 8)}</span>
                </td>
                <td>
                  <span className={`badge ${e.outcome === 'success' ? 'ok' : e.outcome === 'denied' || e.outcome === 'error' ? 'bad' : e.outcome === 'warning' ? 'warn' : ''}`}>{e.outcome}</span>
                </td>
                <td style={{ maxWidth: 380 }}>
                  <details>
                    <summary className="small">details</summary>
                    <Json value={e.details} max={200} />
                  </details>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
