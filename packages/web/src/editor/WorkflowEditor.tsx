import {
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeChange,
  type NodeChange,
} from '@xyflow/react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { get, post, put } from '../api';
import { ErrorBox, Field, JsonEditor, Modal, Status, fmtDate, usePoll } from '../components/ui';
import { useSession } from '../state';
import { Inspector, type Lookups } from './Inspector';
import { CATEGORY_COLORS, fromFlow, newNodeId, toEdge, toFlow, type Issue, type NodeTypeInfo, type RFNode, type WfDefinition, type WfNode } from './model';
import { LookupContext, WfNodeView } from './WfNodeView';

const nodeTypes = { wf: WfNodeView };
const CATEGORY_ORDER = ['trigger', 'ai', 'integration', 'logic', 'human', 'flow', 'data'];
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

export function WorkflowEditor() {
  return (
    <ReactFlowProvider>
      <EditorInner />
    </ReactFlowProvider>
  );
}

function EditorInner() {
  const { id } = useParams<{ id: string }>();
  const { can } = useSession();
  const rf = useReactFlow();
  const [wf, setWf] = useState<any>();
  const [catalog, setCatalog] = useState<Record<string, NodeTypeInfo>>({});
  const [lookups, setLookups] = useState<Lookups>({ agents: [], workflows: [], connections: [] });
  const [nodes, setNodes] = useState<RFNode[]>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  const [variables, setVariables] = useState<Record<string, unknown>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[] | null>(null);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<unknown>();
  const [notice, setNotice] = useState<string>();
  const [run, setRun] = useState<any>(null);
  const [modal, setModal] = useState<null | 'test' | 'publish' | 'secret'>(null);
  const [secret, setSecret] = useState<any>();
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [w, cat, agents, workflows, connections] = await Promise.all([
        get(`/api/workflows/${id}`),
        get<NodeTypeInfo[]>('/api/catalog/nodes'),
        get('/api/agents'),
        get('/api/workflows'),
        get('/api/connections'),
      ]);
      const catMap = Object.fromEntries(cat.map((c) => [c.type, c]));
      setCatalog(catMap);
      setLookups({ agents, workflows, connections });
      setWf(w);
      const flow = toFlow(w.draftDefinition as WfDefinition, catMap);
      setNodes(flow.nodes);
      setEdges(flow.edges);
      setVariables(w.draftDefinition.variables ?? {});
      setDirty(false);
    } catch (e) {
      setError(e);
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);

  const editable = wf ? can('workflow:write', wf.workspaceId) : false;
  const definition = () => fromFlow(nodes, edges, variables);

  const onNodesChange = useCallback((changes: NodeChange<RFNode>[]) => {
    setNodes((ns) => applyNodeChanges(changes, ns));
    if (changes.some((c) => c.type === 'position' || c.type === 'remove')) setDirty(true);
    for (const c of changes) if (c.type === 'remove') setEdges((es) => es.filter((e) => e.source !== c.id && e.target !== c.id));
  }, []);
  const onEdgesChange = useCallback((changes: EdgeChange[]) => {
    setEdges((es) => applyEdgeChanges(changes, es));
    if (changes.some((c) => c.type === 'remove')) setDirty(true);
  }, []);
  const onConnect = useCallback((c: Connection) => {
    if (c.source === c.target) return;
    setEdges((es) => addEdge(toEdge({ id: `e_${Date.now().toString(36)}`, source: c.source, target: c.target, sourcePort: c.sourceHandle ?? 'out' }), es));
    setDirty(true);
  }, []);

  const addNode = (type: string, position?: { x: number; y: number }) => {
    const spec = catalog[type];
    const nodeId = newNodeId(type, new Set(nodes.map((n) => n.id)));
    const node: WfNode = { id: nodeId, type, name: spec?.label ?? type, config: type === 'logic.validate' ? { rules: [] } : {} };
    const pos = position ?? rf.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
    setNodes((ns) => [...ns, { id: nodeId, type: 'wf', position: pos, data: { node, spec } }]);
    setSelected(nodeId);
    setDirty(true);
  };

  const updateNode = (n: WfNode) => {
    setNodes((ns) => ns.map((x) => (x.id === n.id ? { ...x, data: { ...x.data, node: n } } : x)));
    setDirty(true);
  };
  const deleteNode = (nodeId: string) => {
    setNodes((ns) => ns.filter((n) => n.id !== nodeId));
    setEdges((es) => es.filter((e) => e.source !== nodeId && e.target !== nodeId));
    setSelected(null);
    setDirty(true);
  };

  const save = async () => {
    setError(undefined);
    const r = await put(`/api/workflows/${id}`, { definition: definition(), name: wf.name, description: wf.description, callableByAgents: wf.callableByAgents });
    setIssues(r.validation.issues);
    setDirty(false);
    setWf((w: any) => ({ ...w, ...r, versions: w.versions, endpoints: w.endpoints }));
    return r.validation;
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

  // Test-run overlay: poll the run and paint node states on the canvas.
  const pollRun = useCallback(async () => {
    if (!run?.id) return;
    const r = await get(`/api/runs/${run.id}`);
    setRun(r);
  }, [run?.id]);
  usePoll(pollRun, Boolean(run?.id) && !TERMINAL.has(run?.status), 1200);

  const view = useMemo(
    () =>
      nodes.map((n) => ({
        ...n,
        selected: n.id === selected,
        data: { ...n.data, status: run?.nodeStates?.[n.id]?.status, issues: issues?.filter((i) => i.nodeId === n.id) },
      })),
    [nodes, selected, run, issues],
  );

  const upstream = useMemo(() => {
    if (!selected) return [];
    const seen = new Set<string>();
    const walk = (t: string) => {
      for (const e of edges) if (e.target === t && !seen.has(e.source)) {
        seen.add(e.source);
        walk(e.source);
      }
    };
    walk(selected);
    const trig = nodes.find((n) => n.data.spec?.isTrigger)?.id;
    return [...seen].filter((s) => s !== trig);
  }, [selected, edges, nodes]);

  const lookupNames = useMemo(
    () => ({ agents: Object.fromEntries(lookups.agents.map((a) => [a.id, a.name])), workflows: Object.fromEntries(lookups.workflows.map((w) => [w.id, w.name])) }),
    [lookups],
  );

  if (!wf) return error ? <ErrorBox error={error} /> : <div className="empty">Loading…</div>;
  const sel = nodes.find((n) => n.id === selected);
  const byCat = CATEGORY_ORDER.map((cat) => [cat, Object.values(catalog).filter((c) => c.category === cat)] as const);
  const errors = (issues ?? []).filter((i) => i.severity === 'error');

  return (
    <div className="stack" style={{ gap: 10 }}>
      <div className="page-head" style={{ marginBottom: 0 }}>
        <Link to="/workflows">Workflows</Link> /
        <h1>{wf.name}</h1>
        <Status s={wf.status} />
        {wf.publishedVersion && <span className="badge">v{wf.publishedVersion} live</span>}
        {dirty && <span className="badge warn">unsaved</span>}
        {run && (
          <span className="small">
            Test run <Status s={run.status} /> <Link to={`/runs/${run.id}`}>details →</Link>
          </span>
        )}
        <span className="spacer" />
        {editable && (
          <>
            <button disabled={busy} onClick={() => act(async () => void (await save()))}>
              Save
            </button>
            <button disabled={busy} onClick={() => act(async () => setIssues((await post(`/api/workflows/${id}/validate`, { definition: definition() })).issues))}>
              Validate
            </button>
          </>
        )}
        {can('workflow:run', wf.workspaceId) && (
          <button disabled={busy} onClick={() => setModal('test')}>
            ▶ Test run
          </button>
        )}
        {can('workflow:publish', wf.workspaceId) && (
          <button className="primary" disabled={busy} onClick={() => setModal('publish')}>
            Publish
          </button>
        )}
      </div>
      <ErrorBox error={error} />
      {notice && <div className="alert ok">{notice}</div>}
      <div className="editor">
        <div className="palette">
          <div className="small muted">Drag onto the canvas, or click to add.</div>
          {byCat.map(([cat, items]) =>
            items.length ? (
              <div key={cat}>
                <div className="cat" style={{ color: CATEGORY_COLORS[cat] }}>
                  {cat}
                </div>
                {items.map((it) => (
                  <div
                    key={it.type}
                    className="item"
                    draggable={editable}
                    onDragStart={(e) => e.dataTransfer.setData('application/aop-node', it.type)}
                    onClick={() => editable && addNode(it.type)}
                    title={it.description}
                  >
                    {it.label}
                    <small>{it.type}</small>
                  </div>
                ))}
              </div>
            ) : null,
          )}
        </div>
        <div
          className="canvas"
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
          }}
          onDrop={(e) => {
            e.preventDefault();
            const type = e.dataTransfer.getData('application/aop-node');
            if (type && editable) addNode(type, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
          }}
        >
          <LookupContext.Provider value={lookupNames}>
            <ReactFlow
              nodes={view}
              edges={edges}
              nodeTypes={nodeTypes}
              onNodesChange={editable ? onNodesChange : undefined}
              onEdgesChange={editable ? onEdgesChange : undefined}
              onConnect={editable ? onConnect : undefined}
              onNodeClick={(_, n) => setSelected(n.id)}
              onPaneClick={() => setSelected(null)}
              nodesDraggable={editable}
              nodesConnectable={editable}
              deleteKeyCode={editable ? ['Backspace', 'Delete'] : null}
              fitView
              fitViewOptions={{ padding: 0.08 }}
              minZoom={0.2}
            >
              <Background gap={16} color="#e7ebef" />
              <Controls />
              <MiniMap pannable zoomable nodeColor={(n) => CATEGORY_COLORS[(n.data as any)?.spec?.category] ?? '#999'} />
            </ReactFlow>
          </LookupContext.Provider>
          {issues && (
            <div className="issues">
              {issues.length === 0 ? (
                <span style={{ color: 'var(--ok)' }}>✓ Valid: ready to publish</span>
              ) : (
                <>
                  <strong>{errors.length} error(s), {issues.length - errors.length} warning(s)</strong>
                  {issues.map((i, k) => (
                    <div key={k} style={{ color: i.severity === 'error' ? 'var(--bad)' : 'var(--warn)', cursor: i.nodeId ? 'pointer' : 'default' }} onClick={() => i.nodeId && setSelected(i.nodeId)}>
                      {i.nodeId && <code>{i.nodeId}</code>} {i.message}
                    </div>
                  ))}
                </>
              )}
            </div>
          )}
        </div>
        <div className="inspector">
          {sel ? (
            <>
              <h3>Node</h3>
              <Inspector
                node={sel.data.node}
                spec={sel.data.spec}
                lookups={lookups}
                upstream={upstream}
                selfId={wf.id}
                readOnly={!editable}
                onChange={updateNode}
                onDelete={() => deleteNode(sel.id)}
              />
              {can('workflow:run', wf.workspaceId) && !sel.data.spec?.isTrigger && (
                <StepTest
                  key={sel.id}
                  nodeId={sel.id}
                  onTest={async () => {
                    if (editable && dirty) await save();
                    // Upstream outputs from the last test run (if any) are the sample data for this step.
                    const sample: Record<string, unknown> = {};
                    for (const [nid, st] of Object.entries((run?.nodeStates ?? {}) as Record<string, { status: string; output?: unknown }>)) if (st.status === 'succeeded') sample[nid] = st.output;
                    return post(`/api/workflows/${id}/nodes/${sel.id}/test`, { nodes: sample });
                  }}
                />
              )}
              {run?.nodeStates?.[sel.id] && (
                <>
                  <h3>Last test run</h3>
                  <Status s={run.nodeStates[sel.id].status} />
                  <pre className="json" style={{ maxHeight: 220 }}>{JSON.stringify(run.nodeStates[sel.id].output ?? run.nodeStates[sel.id].error ?? null, null, 2)}</pre>
                </>
              )}
            </>
          ) : (
            <WorkflowSettings wf={wf} setWf={setWf} editable={editable} variables={variables} setVariables={(v) => { setVariables(v); setDirty(true); }} onRollback={(v) => act(async () => { const r = await post(`/api/workflows/${id}/rollback`, { version: v }); setNotice(`Published v${r.version} (rollback to v${v})`); await load(); })} onRotate={(kind) => act(async () => { setSecret(await post(`/api/workflows/${id}/endpoints/${kind}/rotate`)); setModal('secret'); await load(); })} canPublish={can('workflow:publish', wf.workspaceId)} />
          )}
        </div>
      </div>

      {modal === 'test' && (
        <TestRunModal
          trigger={nodes.find((n) => n.data.spec?.isTrigger)?.data.node}
          onClose={() => setModal(null)}
          onRun={(payload) =>
            act(async () => {
              if (editable && dirty) await save();
              const r = await post(`/api/workflows/${id}/test`, { payload });
              setRun({ id: r.runId, status: 'queued' });
              setModal(null);
            })
          }
        />
      )}
      {modal === 'publish' && (
        <PublishModal
          onClose={() => setModal(null)}
          onPublish={(changelog) =>
            act(async () => {
              if (editable && dirty) {
                const v = await save();
                if (!v.valid) throw Object.assign(new Error('Fix validation errors before publishing'), { code: 'VALIDATION_FAILED', details: v.issues });
              }
              const r = await post(`/api/workflows/${id}/publish`, { changelog });
              setModal(r.endpoint ? 'secret' : null);
              if (r.endpoint) setSecret(r.endpoint);
              setNotice(`Published version ${r.version}. Running and waiting runs keep the version they started with.`);
              setIssues([]);
              await load();
            })
          }
        />
      )}
      {modal === 'secret' && secret && (
        <Modal title="Inbound endpoint" onClose={() => setModal(null)} footer={<button onClick={() => setModal(null)}>Done</button>}>
          <div className="alert info">The signing secret is shown once. Store it in the sending system; the platform keeps only a reference to it.</div>
          <div className="kv">
            <div>URL</div>
            <code>{secret.url}</code>
            <div>Signing secret</div>
            <code>{secret.signingSecret}</code>
            <div>Signature</div>
            <code>x-signature: sha256=HMAC(secret, "&lt;x-timestamp&gt;.&lt;raw body&gt;")</code>
          </div>
        </Modal>
      )}
    </div>
  );
}

function WorkflowSettings({ wf, setWf, editable, variables, setVariables, onRollback, onRotate, canPublish }: { wf: any; setWf(f: (w: any) => any): void; editable: boolean; variables: Record<string, unknown>; setVariables(v: Record<string, unknown>): void; onRollback(v: number): void; onRotate(kind: string): void; canPublish: boolean }) {
  return (
    <div className="stack">
      <h3>Workflow</h3>
      <fieldset disabled={!editable} style={{ border: 'none', padding: 0, margin: 0 }} className="stack">
        <Field label="Name">
          <input value={wf.name} onChange={(e) => setWf((w) => ({ ...w, name: e.target.value }))} />
        </Field>
        <Field label="Description">
          <textarea value={wf.description} onChange={(e) => setWf((w) => ({ ...w, description: e.target.value }))} />
        </Field>
        <label className="check small">
          <input type="checkbox" checked={wf.callableByAgents} onChange={(e) => setWf((w) => ({ ...w, callableByAgents: e.target.checked }))} /> Agents may start this workflow as a tool
        </label>
        <Field label="Variables (vars.*)">
          <JsonEditor value={variables} onChange={(v) => setVariables(v as Record<string, unknown>)} rows={4} />
        </Field>
      </fieldset>
      {wf.endpoints?.length > 0 && (
        <>
          <h3>Inbound endpoints</h3>
          {wf.endpoints.map((e: any) => (
            <div key={e.kind} className="small">
              <span className="badge info">{e.kind}</span> <code style={{ wordBreak: 'break-all' }}>{e.url}</code>
              {canPublish && (
                <button className="ghost small" onClick={() => onRotate(e.kind)}>
                  Rotate secret
                </button>
              )}
            </div>
          ))}
        </>
      )}
      <h3>Versions</h3>
      {wf.versions?.length ? (
        <table>
          <tbody>
            {wf.versions.map((v: any) => (
              <tr key={v.id}>
                <td>
                  v{v.version} {v.version === wf.publishedVersion && <span className="badge ok">live</span>}
                </td>
                <td className="small">
                  {v.changelog || '—'}
                  <div className="muted">{fmtDate(v.createdAt)}</div>
                </td>
                <td>{canPublish && v.version !== wf.publishedVersion && <button onClick={() => onRollback(v.version)}>Rollback</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="small muted">Not published yet.</div>
      )}
      <div className="small muted">
        Expressions: <code>{'{{nodes.extract.shipmentRef}}'}</code>, <code>{'{{sum(pluck(nodes.extract.containers, "grossWeightKg"))}}'}</code>, <code>{'{{coalesce(trigger.subject, "n/a")}}'}</code>. Only whitelisted functions; no code execution.
      </div>
    </div>
  );
}

function TestRunModal({ trigger, onClose, onRun }: { trigger?: WfNode; onClose(): void; onRun(payload: unknown): void }) {
  const [payload, setPayload] = useState<unknown>(trigger?.config?.sample ?? {});
  const [samples, setSamples] = useState<Array<{ label: string; payload: unknown }>>([]);
  useEffect(() => {
    get('/api/dev/samples')
      .then((s) => setSamples(trigger?.type === 'trigger.email' ? s.emails : trigger?.type === 'trigger.webhook' ? s.manifests : []))
      .catch(() => undefined);
  }, [trigger?.type]);
  return (
    <Modal title="Test run (current draft)" onClose={onClose} footer={<><button onClick={onClose}>Cancel</button><button className="primary" onClick={() => onRun(payload)}>Run</button></>}>
      <div className="alert info">Test runs execute the draft against your real connections (here: the sandbox systems). Approvals and policies apply as in production.</div>
      {samples.length > 0 && (
        <Field label="Sample">
          <select onChange={(e) => e.target.value && setPayload(samples[Number(e.target.value)].payload)} defaultValue="">
            <option value="">Choose a sample…</option>
            {samples.map((s, i) => (
              <option key={i} value={i}>
                {s.label}
              </option>
            ))}
          </select>
        </Field>
      )}
      <Field label="Trigger payload">
        <JsonEditor value={payload} onChange={setPayload} rows={14} />
      </Field>
    </Modal>
  );
}

function PublishModal({ onClose, onPublish }: { onClose(): void; onPublish(changelog: string): void }) {
  const [changelog, setChangelog] = useState('');
  return (
    <Modal title="Publish workflow" onClose={onClose} footer={<><button onClick={onClose}>Cancel</button><button className="primary" onClick={() => onPublish(changelog)}>Publish</button></>}>
      <p className="muted small" style={{ margin: 0 }}>
        Publishing validates the graph and every reference (agents, sub-workflows, connections, actions), pins agent and sub-workflow versions, and creates an immutable version. Runs already in flight keep their version.
      </p>
      <Field label="Change note">
        <input value={changelog} onChange={(e) => setChangelog(e.target.value)} placeholder="What changed?" />
      </Field>
    </Modal>
  );
}

/** "Test step": runs only the selected node against sample data (connector nodes are a dry run). */
function StepTest({ nodeId, onTest }: { nodeId: string; onTest(): Promise<any> }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState<unknown>();
  const label: Record<string, string> = { executed: 'executed', dry_run: 'dry run', not_testable: 'not testable alone', invalid: 'invalid configuration' };
  return (
    <div className="stack" style={{ marginTop: 8 }}>
      <button
        disabled={busy}
        title="Runs only this node. Logic and AI nodes execute; connector nodes are a dry run (no external call, no approval)."
        onClick={async () => {
          setBusy(true);
          setError(undefined);
          try {
            setResult(await onTest());
          } catch (e) {
            setError(e);
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? 'Testing…' : 'Test step'}
      </button>
      <ErrorBox error={error} />
      {result && result.nodeId === nodeId && (
        <div className="small">
          <div>
            <span className="badge">{label[result.mode] ?? result.mode}</span> {result.port && <span className="badge">port: {result.port}</span>}{' '}
            {result.preview && <span className={`badge ${result.preview.outcome === 'would_execute' ? 'ok' : 'warn'}`}>{result.preview.outcome.replace(/_/g, ' ')}</span>}
          </div>
          {result.note && <div className="muted">{result.note}</div>}
          {(result.errors ?? result.preview?.errors) && <div className="alert error">{(result.errors ?? result.preview.errors).join('; ')}</div>}
          {result.preview?.reason && <div className="muted">Policy: {result.preview.reason}</div>}
          <pre className="json" style={{ maxHeight: 220 }}>{JSON.stringify(result.output ?? result.error ?? result.input ?? null, null, 2)}</pre>
        </div>
      )}
    </div>
  );
}
