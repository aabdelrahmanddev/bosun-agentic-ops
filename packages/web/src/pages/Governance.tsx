import { Fragment, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, get, patch, post } from '../api';
import { RuleOfTwo, RuleOfTwoBadge } from '../components/RuleOfTwo';
import { Empty, ErrorBox, Field, fmtDate, fmtUsd, useAsync } from '../components/ui';
import { useSession } from '../state';

const CHANNEL_HINT: Record<string, string> = {
  email: 'bergmann.example · *.bergmann.example · ops@bergmann.example',
  chat: '#ocean-import-ops · #ops-*',
  http: 'api.carrier.example · *.carrier.example',
};

/**
 * Governance controls (ADR-0036 … 0040): egress rules, the Rule of Two at publish, spend scopes, and the review
 * report that closes the loop. Policies (Cedar) decide whether an action may run; these decide where data may go,
 * what an agent may combine, and how much it may spend.
 */
export function Governance() {
  const { can } = useSession();
  const gov = useAsync(() => get('/api/governance'));
  const review = useAsync(() => (can('audit:read') ? get('/api/governance/review') : Promise.resolve(null)));
  const [error, setError] = useState<unknown>();
  const [rule, setRule] = useState({ channel: 'email', pattern: '', note: '' });
  const [open, setOpen] = useState<string | null>(null);
  const manage = can('policy:manage');
  const reload = () => Promise.all([gov.reload(), review.reload()]);
  const run = (p: Promise<unknown>) => p.then(reload).catch(setError);
  const s = gov.data?.settings;
  const r = review.data;

  return (
    <div className="stack">
      <div className="page-head">
        <h1>Governance</h1>
        <span className="small muted">contain the data · scope the access · control the spend · review</span>
      </div>
      <ErrorBox error={error ?? gov.error ?? review.error} />

      {s && (
        <div className="grid3">
          <div className="card stack">
            <h3>Egress</h3>
            <select disabled={!manage} value={s.egressMode} onChange={(e) => run(patch('/api/governance/settings', { egressMode: e.target.value }))}>
              <option value="enforce">enforce: only listed destinations</option>
              <option value="monitor">monitor: allow and record unlisted</option>
            </select>
            <div className="small muted">E-mail recipients, chat channels and HTTP hosts chosen at run time are checked by the tool gateway. Approvals do not override it.</div>
          </div>
          <div className="card stack">
            <h3>Rule of Two at publish</h3>
            <select disabled={!manage} value={s.capabilityPolicy} onChange={(e) => run(patch('/api/governance/settings', { capabilityPolicy: e.target.value }))}>
              <option value="warn">warn: publish and record</option>
              <option value="enforce">enforce: refuse to publish</option>
              <option value="off">off</option>
            </select>
            <div className="small muted">An agent may hold at most two of: untrusted input, private data, ungated state change.</div>
          </div>
          <div className="card stack">
            <h3>Per-run model spend cap</h3>
            <div className="row">
              <input
                disabled={!manage}
                type="number"
                step="0.01"
                min="0"
                placeholder="no cap"
                defaultValue={s.maxRunCostUsd ?? ''}
                key={String(s.maxRunCostUsd)}
                onBlur={(e) => {
                  const v = e.target.value === '' ? null : Number(e.target.value);
                  if (v !== s.maxRunCostUsd) run(patch('/api/governance/settings', { maxRunCostUsd: v }));
                }}
                style={{ width: 140 }}
              />
              <span className="small muted">USD per workflow run</span>
            </div>
            <div className="small muted">Hard stop inside the monthly budgets: the next model call of that run is refused.</div>
          </div>
        </div>
      )}

      {r && r.recommendations.length > 0 && (
        <div className="card stack">
          <h2>To review ({r.recommendations.length})</h2>
          <table>
            <tbody>
              {r.recommendations.map((x: any, i: number) => (
                <tr key={i}>
                  <td style={{ width: 120 }}>
                    <span className={`badge ${x.kind === 'rule_of_two' ? 'warn' : x.kind === 'refusals' ? 'bad' : 'info'}`}>{x.kind.replace(/_/g, ' ')}</span>
                  </td>
                  <td style={{ width: 260 }}>
                    <strong>{x.subject}</strong>
                  </td>
                  <td className="small">{x.text}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {r && (
        <div className="card stack">
          <h2>Agents: granted, used, refused (last {r.windowDays} days)</h2>
          <table>
            <thead>
              <tr>
                <th>Agent</th>
                <th>Rule of Two</th>
                <th>Granted / used</th>
                <th>Refused</th>
                <th>Runs</th>
                <th>Model spend</th>
              </tr>
            </thead>
            <tbody>
              {r.agents.map((a: any) => (
                <Fragment key={a.id}>
                  <tr onClick={() => setOpen(open === a.id ? null : a.id)} style={{ cursor: 'pointer' }}>
                    <td>
                      <Link to={`/agents/${a.id}`} onClick={(e) => e.stopPropagation()}>
                        {a.name}
                      </Link>
                      <div className="small muted">
                        {a.workspace} · {a.version ? `v${a.version}` : 'draft'}
                      </div>
                    </td>
                    <td>
                      <RuleOfTwoBadge profile={a.capabilities} />
                    </td>
                    <td className="small">
                      {a.granted.map((t: string) => (
                        <div key={t}>
                          <code>{t}</code>{' '}
                          {a.runs === 0 ? <span className="muted">no runs yet</span> : a.unused.includes(t) ? <span className="badge warn">unused</span> : <span className="muted">{a.used.find((u: any) => u.toolRef === t)?.calls} calls</span>}
                        </div>
                      ))}
                      {!a.granted.length && <span className="muted">no connector tools</span>}
                    </td>
                    <td>{a.refusals ? <span className="badge bad">{a.refusals}</span> : <span className="muted">0</span>}</td>
                    <td className="small">
                      {a.runs}
                      <div className="muted">{a.lastRun ? fmtDate(a.lastRun) : ''}</div>
                    </td>
                    <td>{fmtUsd(a.costUsd)}</td>
                  </tr>
                  {open === a.id && (
                    <tr>
                      <td colSpan={6}>
                        <RuleOfTwo profile={a.capabilities} />
                        {a.recentRefusals.length > 0 && (
                          <div className="small" style={{ marginTop: 8 }}>
                            <strong>Recent refusals</strong>
                            {a.recentRefusals.map((d: any, i: number) => (
                              <div key={i}>
                                <code>{d.action}</code> {d.toolRef}: {d.reason}
                              </div>
                            ))}
                          </div>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="grid2">
        <div className="card stack">
          <h2>Egress rules</h2>
          {(gov.data?.egressRules ?? []).length === 0 ? (
            <Empty>No destinations allowed yet{s?.egressMode === 'enforce' ? ': nothing chosen at run time can leave.' : '.'}</Empty>
          ) : (
            <table>
              <tbody>
                {gov.data.egressRules.map((x: any) => (
                  <tr key={x.id}>
                    <td style={{ width: 60 }}>
                      <span className="badge">{x.channel}</span>
                    </td>
                    <td>
                      <code>{x.pattern}</code>
                      <div className="small muted">{x.note}</div>
                    </td>
                    <td style={{ width: 80 }}>{manage && <button className="ghost" onClick={() => run(api('DELETE', `/api/governance/egress/${x.id}`))}>Remove</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {manage && (
            <div className="row" style={{ alignItems: 'flex-end' }}>
              <Field label="Channel">
                <select value={rule.channel} onChange={(e) => setRule({ ...rule, channel: e.target.value })}>
                  <option value="email">email</option>
                  <option value="chat">chat</option>
                  <option value="http">http</option>
                </select>
              </Field>
              <Field label="Destination" hint={CHANNEL_HINT[rule.channel]}>
                <input value={rule.pattern} onChange={(e) => setRule({ ...rule, pattern: e.target.value })} style={{ width: 220 }} />
              </Field>
              <Field label="Why">
                <input value={rule.note} onChange={(e) => setRule({ ...rule, note: e.target.value })} style={{ width: 180 }} />
              </Field>
              <button className="primary" disabled={!rule.pattern} onClick={() => run(post('/api/governance/egress', rule).then(() => setRule({ ...rule, pattern: '', note: '' })))}>
                Allow
              </button>
            </div>
          )}
        </div>
        <div className="card stack">
          <h2>Egress attempts outside the rules</h2>
          {!r ? (
            <Empty>Needs audit access.</Empty>
          ) : r.egress.length === 0 ? (
            <Empty>None in the last {r.windowDays} days.</Empty>
          ) : (
            <table>
              <tbody>
                {r.egress.map((e: any, i: number) => (
                  <tr key={i}>
                    <td>
                      <span className={`badge ${e.action === 'egress.denied' ? 'bad' : 'warn'}`}>{e.action === 'egress.denied' ? 'blocked' : 'sent, unlisted'}</span>
                    </td>
                    <td>
                      <span className="badge">{e.channel}</span> <code>{e.destination}</code>
                    </td>
                    <td className="small">
                      {e.attempts}× · {fmtDate(e.lastAt)}
                    </td>
                    <td>{manage && e.action === 'egress.unlisted' && <button className="ghost" onClick={() => run(post('/api/governance/egress', { channel: e.channel, pattern: e.channel === 'email' ? e.destination.split('@')[1] : e.destination, note: 'Added from review' }))}>Allow</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {r && (
            <>
              <h2>Workspace budgets (this month)</h2>
              <table>
                <tbody>
                  {r.workspaces.map((w: any) => (
                    <tr key={w.id}>
                      <td>{w.name}</td>
                      <td style={{ width: 100 }}>{fmtUsd(w.spentUsd)}</td>
                      <td style={{ width: 170 }}>
                        <input
                          disabled={!can('workspace:manage')}
                          type="number"
                          min="0"
                          step="1"
                          placeholder="no budget"
                          defaultValue={w.budgetUsd ?? ''}
                          key={String(w.budgetUsd)}
                          onBlur={(e) => {
                            const v = e.target.value === '' ? null : Number(e.target.value);
                            if (v !== w.budgetUsd) run(patch(`/api/workspaces/${w.id}/budget`, { monthlyModelBudgetUsd: v }));
                          }}
                          style={{ width: 120 }}
                        />{' '}
                        <span className="small muted">USD</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
