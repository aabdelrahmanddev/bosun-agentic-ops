import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { get, post, put } from '../api';
import { RuleOfTwo } from '../components/RuleOfTwo';
import { ErrorBox, Field, Json, JsonEditor, Status, Tabs, fmtDate, useAsync } from '../components/ui';
import { Trace } from '../components/Trace';
import { useSession } from '../state';

/** Agent builder: definition (instructions, model, tools, knowledge, output contract, budgets), versions, test console. */
export function AgentEditor() {
  const { id } = useParams<{ id: string }>();
  const { can } = useSession();
  const agent = useAsync(() => get(`/api/agents/${id}`), [id]);
  const conns = useAsync(() => get('/api/connections'));
  const runs = useAsync(() => get(`/api/agents/${id}/runs`), [id]);
  const caps = useAsync(() => get(`/api/agents/${id}/capabilities`), [id]);
  const [spec, setSpec] = useState<any>();
  const [tab, setTab] = useState<'definition' | 'test' | 'versions' | 'runs'>('definition');
  const [error, setError] = useState<unknown>();
  const [notice, setNotice] = useState<string>();
  const [dirty, setDirty] = useState(false);
  const [testInput, setTestInput] = useState<unknown>({ shipmentRef: 'HF-SEA-10023' });
  const [testResult, setTestResult] = useState<any>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (agent.data) setSpec(agent.data.draftSpec);
  }, [agent.data]);

  const tools = useMemo(
    () => (conns.data ?? []).flatMap((c: any) => (c.connector?.actions ?? []).map((a: any) => ({ ref: `${c.name}.${a.id}`, label: `${c.name} · ${a.name}`, risk: a.risk }))),
    [conns.data],
  );
  if (!agent.data || !spec) return agent.error ? <ErrorBox error={agent.error} /> : <div className="empty">Loading…</div>;
  const a = agent.data;
  const editable = can('agent:write', a.workspaceId);
  const set = (patch: Record<string, unknown>) => {
    setSpec({ ...spec, ...patch });
    setDirty(true);
  };
  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await fn();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    await put(`/api/agents/${id}`, { spec });
    setDirty(false);
    await caps.reload();
  };

  return (
    <div>
      <div className="page-head">
        <Link to="/agents">Agents</Link> /<h1>{a.name}</h1>
        <Status s={a.status} />
        {a.publishedVersion && <span className="badge">v{a.publishedVersion} live</span>}
        {dirty && <span className="badge warn">unsaved</span>}
        <span className="spacer" />
        {editable && (
          <button disabled={busy} onClick={() => act(async () => { await save(); setNotice('Draft saved'); await agent.reload(); })}>
            Save draft
          </button>
        )}
        {can('agent:publish', a.workspaceId) && (
          <button className="primary" disabled={busy} onClick={() => act(async () => { if (dirty) await save(); const r = await post(`/api/agents/${id}/publish`, { changelog: 'Published from the agent builder' }); setNotice(`Published v${r.version}. Workflows pick it up when they are republished (versions are pinned).${r.capabilities && !r.capabilities.ruleOfTwo ? ` Rule of Two warning recorded: ${r.capabilities.summary}` : ''}`); await agent.reload(); await caps.reload(); })}>
            Publish
          </button>
        )}
        {can('agent:publish', a.workspaceId) && a.status === 'published' && (
          <button
            disabled={busy}
            title="No new runs or new references; workflows that pinned a version keep working. Publishing again reactivates it."
            onClick={() =>
              act(async () => {
                if (!window.confirm(`Deprecate "${a.name}"? New runs and new references will be refused.`)) return;
                const r = await post(`/api/agents/${id}/deprecate`, {});
                const pinned = (r.stillPinnedBy ?? []).map((w: { name: string }) => w.name);
                setNotice(pinned.length ? `Deprecated. Still pinned by: ${pinned.join(', ')} (they keep working until republished).` : 'Deprecated.');
                await agent.reload();
              })
            }
          >
            Deprecate
          </button>
        )}
      </div>
      <ErrorBox error={error} />
      {a.status === 'deprecated' && <div className="alert warn">This agent is deprecated: it cannot be run or newly referenced. Publish a new version to reactivate it.</div>}
      {notice && <div className="alert ok">{notice}</div>}
      <Tabs value={tab} onChange={setTab} tabs={[['definition', 'Definition'], ['test', 'Test console'], ['versions', `Versions (${a.versions.length})`], ['runs', 'Runs']]} />
      {tab === 'definition' && (
        <fieldset disabled={!editable} style={{ border: 'none', padding: 0 }}>
          <div className="grid2">
            <div className="card stack">
              <Field label="Name">
                <input value={spec.name} onChange={(e) => set({ name: e.target.value })} />
              </Field>
              <Field label="Description">
                <input value={spec.description ?? ''} onChange={(e) => set({ description: e.target.value })} />
              </Field>
              <Field label="Instructions" hint="Platform safety rules (untrusted data, no credentials, approvals) are appended automatically and cannot be removed.">
                <textarea rows={10} value={spec.instructions} onChange={(e) => set({ instructions: e.target.value })} />
              </Field>
              <div className="row">
                <Field label="Model tier">
                  <select value={spec.model?.tier ?? 'small'} onChange={(e) => set({ model: { ...spec.model, tier: e.target.value } })}>
                    <option value="small">small (fast, cheap)</option>
                    <option value="large">large (reasoning)</option>
                  </select>
                </Field>
                <Field label="Temperature">
                  <input type="number" step={0.1} min={0} max={1} value={spec.model?.temperature ?? 0.2} onChange={(e) => set({ model: { ...spec.model, temperature: Number(e.target.value) } })} />
                </Field>
              </div>
            </div>
            <div className="card stack">
              <h3>Tools</h3>
              <div className="small muted">The agent can only request these. Every call is still checked by policy; destructive actions always need a human approval.</div>
              <div style={{ maxHeight: 220, overflow: 'auto' }}>
                {tools.map((t: any) => (
                  <label key={t.ref} className="check small">
                    <input type="checkbox" checked={spec.tools?.includes(t.ref)} onChange={(e) => set({ tools: e.target.checked ? [...(spec.tools ?? []), t.ref] : spec.tools.filter((x: string) => x !== t.ref) })} />
                    <code>{t.ref}</code> <span className={`badge ${t.risk === 'destructive' ? 'bad' : t.risk === 'write' ? 'warn' : ''}`}>{t.risk}</span>
                  </label>
                ))}
              </div>
              <h3>Knowledge</h3>
              <label className="check small">
                <input type="checkbox" checked={spec.knowledge?.enabled} onChange={(e) => set({ knowledge: { ...spec.knowledge, enabled: e.target.checked } })} /> Retrieve company knowledge
              </label>
              <label className="check small">
                <input type="checkbox" checked={spec.knowledge?.required} onChange={(e) => set({ knowledge: { ...spec.knowledge, required: e.target.checked } })} /> Required (fail instead of degrading when unavailable)
              </label>
              <Field label="Tags">
                <input value={(spec.knowledge?.tags ?? []).join(', ')} onChange={(e) => set({ knowledge: { ...spec.knowledge, tags: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) } })} />
              </Field>
              <h3>Budgets</h3>
              <div className="grid2">
                {(['maxIterations', 'maxToolCalls', 'maxTokens', 'timeoutMs'] as const).map((k) => (
                  <Field key={k} label={k}>
                    <input type="number" value={spec.limits?.[k] ?? ''} onChange={(e) => set({ limits: { ...spec.limits, [k]: Number(e.target.value) } })} />
                  </Field>
                ))}
              </div>
            </div>
          </div>
          <div className="card stack" style={{ marginTop: 16 }}>
            <div className="row">
              <h3 style={{ margin: 0 }}>Capability profile (Rule of Two)</h3>
              <span className="small muted">
                {dirty ? 'Save the draft to re-check.' : `Checked at publish: ${caps.data?.capabilityPolicy ?? '…'}. Each tool is evaluated against the current policies for this agent.`}
              </span>
            </div>
            <RuleOfTwo profile={caps.data?.draft} />
          </div>
          <div className="card" style={{ marginTop: 16 }}>
            <Field label="Output contract (JSON Schema)" hint="The harness validates the final answer and asks the model to repair it once.">
              <JsonEditor value={spec.outputSchema ?? {}} onChange={(v) => set({ outputSchema: Object.keys(v as object).length ? v : undefined })} rows={12} />
            </Field>
          </div>
        </fieldset>
      )}
      {tab === 'test' && (
        <div className="grid2">
          <div className="card stack">
            <Field label="Input">
              <JsonEditor value={testInput} onChange={setTestInput} rows={10} />
            </Field>
            <div className="row">
              <button className="primary" disabled={busy} onClick={() => act(async () => { if (dirty) await save(); setTestResult(await post(`/api/agents/${id}/run`, { input: testInput, draft: true })); await runs.reload(); })}>
                Run draft
              </button>
              {a.publishedVersion && (
                <button disabled={busy} onClick={() => act(async () => setTestResult(await post(`/api/agents/${id}/run`, { input: testInput })))}>
                  Run v{a.publishedVersion}
                </button>
              )}
            </div>
            <div className="small muted">Test runs use real connections and real policies; destructive actions create approval requests.</div>
          </div>
          <div className="card stack">
            {testResult ? (
              <>
                <div className="row">
                  <Status s={testResult.result.status} /> {testResult.result.contextDegraded && <span className="badge warn">context degraded</span>}
                  <span className="small muted">
                    {testResult.result.usage.modelCalls} model calls · {testResult.result.usage.toolCalls} tool calls · ${testResult.result.usage.costUsd}
                  </span>
                </div>
                {testResult.result.error && <div className="alert error">{testResult.result.error.code}: {testResult.result.error.message}</div>}
                {testResult.result.pendingApprovals.length > 0 && <div className="alert info">Waiting for approval: <Link to="/approvals">{testResult.result.pendingApprovals.length} request(s)</Link></div>}
                {testResult.result.deniedActions.length > 0 && <div className="alert error">Denied: {testResult.result.deniedActions.map((d: any) => `${d.toolRef} (${d.reason})`).join('; ')}</div>}
                <Json value={testResult.result.output} />
                <h3>Trace</h3>
                <Trace steps={testResult.result.steps} />
              </>
            ) : (
              <div className="muted">Run the agent to see its output and full trace.</div>
            )}
          </div>
        </div>
      )}
      {tab === 'versions' && (
        <table>
          <thead>
            <tr>
              <th>Version</th>
              <th>Change</th>
              <th>Hash</th>
              <th>Published</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {a.versions.map((v: any) => (
              <tr key={v.id}>
                <td>v{v.version} {v.version === a.publishedVersion && <span className="badge ok">live</span>}</td>
                <td>{v.changelog || '—'}</td>
                <td className="mono small">{v.specHash.slice(0, 12)}</td>
                <td className="small">{fmtDate(v.createdAt)}</td>
                <td>
                  {can('agent:publish', a.workspaceId) && v.version !== a.publishedVersion && (
                    <button onClick={() => act(async () => { const r = await post(`/api/agents/${id}/rollback`, { version: v.version }); setNotice(`Published v${r.version} with the definition of v${v.version}`); await agent.reload(); })}>Rollback</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {tab === 'runs' && (
        <table>
          <thead>
            <tr>
              <th>Run</th>
              <th>Version</th>
              <th>Status</th>
              <th>Workflow run</th>
              <th>Cost</th>
              <th>Started</th>
            </tr>
          </thead>
          <tbody>
            {(runs.data ?? []).map((r: any) => (
              <tr key={r.id}>
                <td className="mono small">{r.id.slice(0, 8)}</td>
                <td>{r.version ? `v${r.version}` : 'draft'}</td>
                <td><Status s={r.status} /></td>
                <td>{r.workflowRunId ? <Link to={`/runs/${r.workflowRunId}`}>{r.workflowRunId.slice(0, 8)}</Link> : 'interactive'}</td>
                <td>${(r.usage?.costUsd ?? 0).toFixed(4)}</td>
                <td className="small">{fmtDate(r.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
