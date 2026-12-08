import { useState } from 'react';
import { get, patch, post } from '../api';
import { ErrorBox, Field, Json, Status, useAsync } from '../components/ui';
import { useSession } from '../state';

/** Policy administration (Cedar). Access rules (allow/deny) and approval rules are separate: an approval rule never grants access. */
export function Policies() {
  const { can } = useSession();
  const list = useAsync(() => get('/api/policies'));
  const conns = useAsync(() => get('/api/connections'));
  const [form, setForm] = useState({ name: '', description: '', effect: 'allow', cedar: 'permit(principal is Agent, action == Action::"crm.create_note", resource);' });
  const [sim, setSim] = useState<any>({ principalType: 'Agent', toolRef: '', input: {} });
  const [simResult, setSimResult] = useState<any>();
  const [error, setError] = useState<unknown>();
  const toolRefs = (conns.data ?? []).flatMap((c: any) => (c.connector?.actions ?? []).map((a: any) => `${c.name}.${a.id}`));
  return (
    <div className="stack">
      <div className="page-head">
        <h1>Policies</h1>
      </div>
      <ErrorBox error={error ?? list.error} />
      <div className="card">
        <h2>Platform baseline (cannot be changed by tenants)</h2>
        <table>
          <tbody>
            {(list.data?.platform ?? []).map((r: any) => (
              <tr key={r.id}>
                <td style={{ width: 260 }}>
                  <strong>{r.name}</strong>
                  <div className="small muted">{r.description}</div>
                </td>
                <td>
                  <Status s={r.effect} />
                </td>
                <td>
                  <code className="small">{r.cedar}</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="card">
        <h2>Organization rules</h2>
        <table>
          <tbody>
            {(list.data?.tenant ?? []).map((r: any) => (
              <tr key={r.id}>
                <td style={{ width: 260 }}>
                  <strong>{r.name}</strong>
                  <div className="small muted">{r.description}</div>
                </td>
                <td>
                  <Status s={r.effect} />
                </td>
                <td>
                  <code className="small">{r.cedar}</code>
                </td>
                <td>
                  {can('policy:manage') ? (
                    <label className="check small">
                      <input type="checkbox" checked={r.enabled} onChange={(e) => patch(`/api/policies/${r.id}`, { enabled: e.target.checked }).then(list.reload).catch(setError)} /> enabled
                    </label>
                  ) : (
                    <Status s={r.enabled ? 'active' : 'draft'} />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="grid2">
        {can('policy:manage') && (
          <div className="card stack">
            <h2>Add rule</h2>
            <Field label="Name">
              <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </Field>
            <Field label="Description">
              <input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </Field>
            <Field label="Effect" hint="allow/require_approval use permit(...); deny uses forbid(...)">
              <select value={form.effect} onChange={(e) => setForm({ ...form, effect: e.target.value })}>
                <option value="allow">allow</option>
                <option value="require_approval">require_approval</option>
                <option value="deny">deny</option>
              </select>
            </Field>
            <Field label="Cedar" hint='Principals: User, Agent, WorkflowRun. Actions: "<connector>.<action>", groups "<connector>", "risk:read|write|destructive". context.input = tool input.'>
              <textarea className="code" value={form.cedar} onChange={(e) => setForm({ ...form, cedar: e.target.value })} />
            </Field>
            <button className="primary" onClick={() => post('/api/policies', form).then(list.reload).catch(setError)}>
              Validate and add
            </button>
          </div>
        )}
        <div className="card stack">
          <h2>Simulate a decision</h2>
          <div className="row">
            <Field label="Principal">
              <select value={sim.principalType} onChange={(e) => setSim({ ...sim, principalType: e.target.value })}>
                <option>Agent</option>
                <option>WorkflowRun</option>
                <option>User</option>
              </select>
            </Field>
            <Field label="Tool">
              <select value={sim.toolRef} onChange={(e) => setSim({ ...sim, toolRef: e.target.value })}>
                <option value="">Choose…</option>
                {toolRefs.map((t: string) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </Field>
          </div>
          <Field label="Input (context.input)">
            <textarea className="code" defaultValue="{}" onChange={(e) => { try { setSim({ ...sim, input: JSON.parse(e.target.value) }); } catch { /* typing */ } }} />
          </Field>
          <button onClick={() => post('/api/policies/simulate', sim).then(setSimResult).catch(setError)}>Simulate</button>
          {simResult && (
            <>
              <div>
                Decision: <Status s={simResult.effect} />
              </div>
              <Json value={simResult} max={220} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
