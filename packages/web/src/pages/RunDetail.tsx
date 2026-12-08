import { Background, Controls, ReactFlow, ReactFlowProvider } from '@xyflow/react';
import { useCallback, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { get, post } from '../api';
import { ErrorBox, Json, Status, Tabs, fmtDate, fmtUsd, useAsync, usePoll } from '../components/ui';
import { Trace } from '../components/Trace';
import { toFlow, type NodeTypeInfo } from '../editor/model';
import { LookupContext, WfNodeView } from '../editor/WfNodeView';
import { useSession } from '../state';

const nodeTypes = { wf: WfNodeView };
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

/** Run details: graph with node states, node timeline with inputs/outputs, agent traces, tool calls with policy decisions. */
export function RunDetail() {
  const { id } = useParams<{ id: string }>();
  const nav = useNavigate();
  const { can } = useSession();
  const run = useAsync(() => get(`/api/runs/${id}`), [id]);
  const catalog = useAsync(() => get<NodeTypeInfo[]>('/api/catalog/nodes'));
  const names = useAsync(async () => {
    const [agents, workflows] = await Promise.all([get<Array<{ id: string; name: string }>>('/api/agents'), get<Array<{ id: string; name: string }>>('/api/workflows')]);
    return { agents: Object.fromEntries(agents.map((a) => [a.id, a.name])), workflows: Object.fromEntries(workflows.map((w) => [w.id, w.name])) };
  });
  const [tab, setTab] = useState<'nodes' | 'agents' | 'tools' | 'payload'>('nodes');
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<unknown>();
  const reload = useCallback(() => void run.reload(), [run.reload]);
  usePoll(reload, Boolean(run.data) && !TERMINAL.has(run.data.status), 1500);

  const flow = useMemo(() => {
    if (!run.data?.definition || !catalog.data) return { nodes: [], edges: [] };
    const cat = Object.fromEntries(catalog.data.map((c) => [c.type, c]));
    const f = toFlow(run.data.definition, cat);
    return {
      nodes: f.nodes.map((n) => ({ ...n, draggable: false, selected: n.id === selected, data: { ...n.data, status: run.data.nodeStates?.[n.id]?.status } })),
      edges: f.edges.map((e) => {
        const s = run.data.nodeStates?.[e.source];
        const live = s && (s.status === 'succeeded' || s.status === 'failed') && (s.port ?? 'out') === (e.sourceHandle ?? 'out');
        return { ...e, animated: Boolean(live && run.data.nodeStates?.[e.target]?.status === 'running'), style: live ? { stroke: '#1e7b4f', strokeWidth: 2 } : { stroke: '#cfd6de' } };
      }),
    };
  }, [run.data, catalog.data, selected]);

  if (!run.data) return run.error ? <ErrorBox error={run.error} /> : <div className="empty">Loading…</div>;
  const r = run.data;
  const nodeRuns = selected ? r.nodeRuns.filter((n: any) => n.nodeId === selected) : r.nodeRuns;
  return (
    <div className="stack">
      <div className="page-head" style={{ marginBottom: 0 }}>
        <Link to="/runs">Runs</Link> /
        <h1>
          {r.workflowName} <span className="mono small muted">{r.id.slice(0, 8)}</span>
        </h1>
        <Status s={r.status} />
        <span className="badge">{r.version ? `v${r.version}` : 'draft'}</span>
        {r.isTest && <span className="badge warn">test</span>}
        <span className="spacer" />
        {!TERMINAL.has(r.status) && can('run:cancel') && (
          <button className="danger" onClick={() => post(`/api/runs/${id}/cancel`).then(reload).catch(setError)}>
            Cancel run
          </button>
        )}
        {TERMINAL.has(r.status) && can('workflow:run') && (
          <button onClick={() => post(`/api/runs/${id}/rerun`).then((x) => nav(`/runs/${x.runId}`)).catch(setError)}>Re-run with same input</button>
        )}
      </div>
      <ErrorBox error={error} />
      <div className="grid3">
        <div className="card kv">
          <div>Trigger</div>
          <div>{r.triggerType}</div>
          <div>Started</div>
          <div>{fmtDate(r.createdAt)}</div>
          <div>Completed</div>
          <div>{fmtDate(r.completedAt)}</div>
        </div>
        <div className="card kv">
          <div>Cost</div>
          <div>{fmtUsd(r.costUsd)}</div>
          <div>Correlation</div>
          <div className="mono small">{r.correlationId}</div>
          <div>Parent</div>
          <div>{r.parentRunId ? <Link to={`/runs/${r.parentRunId}`}>{r.parentRunId.slice(0, 8)}</Link> : '—'}</div>
        </div>
        <div className="card">
          {r.error ? (
            <div className="alert error">
              <strong>{r.error.code}</strong> at <code>{r.error.nodeId}</code>: {r.error.message}
            </div>
          ) : r.status === 'waiting' ? (
            <div className="alert info">
              Waiting. {r.approvals.some((a: any) => a.status === 'pending') ? <Link to="/approvals">An approval is pending.</Link> : 'Parked on a timer, retry or child run.'}
            </div>
          ) : (
            <div className="small muted">Children: {r.children.map((c: any) => <Link key={c.id} to={`/runs/${c.id}`} style={{ marginRight: 6 }}>{c.id.slice(0, 8)} <Status s={c.status} /></Link>)}</div>
          )}
        </div>
      </div>
      <div className="card" style={{ height: 380, padding: 0 }}>
        <ReactFlowProvider>
          <LookupContext.Provider value={names.data ?? { agents: {}, workflows: {} }}>
            <ReactFlow nodes={flow.nodes} edges={flow.edges} nodeTypes={nodeTypes} fitView nodesConnectable={false} onNodeClick={(_, n) => setSelected(n.id === selected ? null : n.id)} onPaneClick={() => setSelected(null)}>
              <Background gap={16} color="#eef1f4" />
              <Controls showInteractive={false} />
            </ReactFlow>
          </LookupContext.Provider>
        </ReactFlowProvider>
      </div>
      <Tabs value={tab} onChange={setTab} tabs={[['nodes', `Node timeline${selected ? ` (${selected})` : ''}`], ['agents', `Agent runs (${r.agentRuns.length})`], ['tools', `Tool calls (${r.toolInvocations.length})`], ['payload', 'Trigger & output']]} />
      {tab === 'nodes' && (
        <table>
          <thead>
            <tr>
              <th>Node</th>
              <th>Attempt</th>
              <th>Status</th>
              <th>Input</th>
              <th>Output / error</th>
              <th>Time</th>
            </tr>
          </thead>
          <tbody>
            {nodeRuns.map((n: any) => (
              <tr key={`${n.nodeId}:${n.attempt}`}>
                <td>
                  <code>{n.nodeId}</code>
                  <div className="small muted">{n.nodeType}</div>
                </td>
                <td>{n.attempt}</td>
                <td>
                  <Status s={n.status} /> {n.port && n.port !== 'out' && <span className="badge">{n.port}</span>}
                </td>
                <td style={{ maxWidth: 320 }}>
                  <details>
                    <summary className="small">input</summary>
                    <Json value={n.input} max={220} />
                  </details>
                </td>
                <td style={{ maxWidth: 420 }}>{n.error ? <div className="small" style={{ color: 'var(--bad)' }}>{n.error.code}: {n.error.message}</div> : <details><summary className="small">output</summary><Json value={n.output} max={260} /></details>}</td>
                <td className="small">{fmtDate(n.startedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {tab === 'agents' &&
        r.agentRuns.map((a: any) => (
          <div key={a.id} className="card stack">
            <div className="row">
              <strong>Agent run {a.id.slice(0, 8)}</strong> <span className="badge">node {a.nodeId}</span> <span className="badge">v{a.version}</span> <Status s={a.status} />
              {a.usage?.contextDegraded && <span className="badge warn">context degraded</span>}
              <span className="small muted">{a.usage?.modelCalls} model calls · {a.usage?.toolCalls} tool calls · ${a.usage?.costUsd}</span>
            </div>
            {a.usage?.deniedActions?.length > 0 && <div className="alert error">Blocked: {a.usage.deniedActions.map((d: any) => `${d.toolRef} (${d.reason})`).join('; ')}</div>}
            <div className="grid2">
              <div>
                <h3>Output</h3>
                <Json value={a.output} />
              </div>
              <div>
                <h3>Trace</h3>
                <Trace steps={a.steps} />
              </div>
            </div>
          </div>
        ))}
      {tab === 'tools' && (
        <table>
          <thead>
            <tr>
              <th>Tool</th>
              <th>Principal</th>
              <th>Policy</th>
              <th>Status</th>
              <th>Output / error</th>
              <th>ms</th>
            </tr>
          </thead>
          <tbody>
            {r.toolInvocations.map((t: any) => (
              <tr key={t.idempotencyKey}>
                <td>
                  <code>{t.toolRef}</code>
                  <div className="small muted mono">{t.idempotencyKey.slice(0, 40)}</div>
                </td>
                <td>{t.principal.type}</td>
                <td>
                  <Status s={t.decision?.effect} />
                  <div className="small muted">{(t.decision?.matched ?? []).join(', ')}</div>
                </td>
                <td><Status s={t.status} /></td>
                <td style={{ maxWidth: 420 }}>{t.error ? <span className="small">{t.error.message}</span> : <details><summary className="small">output</summary><Json value={t.output} max={200} /></details>}</td>
                <td>{t.durationMs}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {tab === 'payload' && (
        <div className="grid2">
          <div>
            <h3>Trigger payload</h3>
            <Json value={r.triggerPayload} />
          </div>
          <div>
            <h3>Run output</h3>
            <Json value={r.output} />
          </div>
        </div>
      )}
    </div>
  );
}
