import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { get, post } from '../api';
import { Empty, ErrorBox, Field, Modal, Status, fmtDate, useAsync } from '../components/ui';
import { useSession } from '../state';

export function Agents() {
  const { workspaceId, me, can } = useSession();
  const nav = useNavigate();
  const list = useAsync(() => get(`/api/agents${workspaceId ? `?workspaceId=${workspaceId}` : ''}`), [workspaceId]);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [ws, setWs] = useState(workspaceId ?? me?.workspaces[0]?.id ?? '');
  const [error, setError] = useState<unknown>();
  const [description, setDescription] = useState('');
  const [draft, setDraft] = useState<{ spec: any; warnings: string[] } | null>(null);
  const [drafting, setDrafting] = useState(false);
  const draftWithAi = async () => {
    setDrafting(true);
    setError(undefined);
    try {
      const d = await post('/api/agents/draft', { workspaceId: ws, description });
      setDraft(d);
      setName(d.spec.name);
    } catch (e) {
      setError(e);
    } finally {
      setDrafting(false);
    }
  };
  return (
    <div>
      <div className="page-head">
        <h1>Agents</h1>
        <span className="spacer" />
        {can('agent:write') && (
          <button className="primary" onClick={() => setCreating(true)}>
            New agent
          </button>
        )}
      </div>
      <ErrorBox error={list.error} />
      {list.data?.length === 0 ? (
        <Empty>No agents yet.</Empty>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Status</th>
              <th>Model tier</th>
              <th>Tools</th>
              <th>Updated</th>
            </tr>
          </thead>
          <tbody>
            {(list.data ?? []).map((a: any) => (
              <tr key={a.id} className="clickable" onClick={() => nav(`/agents/${a.id}`)}>
                <td>
                  <strong>{a.name}</strong>
                  <div className="small muted">{a.description}</div>
                </td>
                <td>
                  <Status s={a.status} /> {a.publishedVersion && <span className="badge">v{a.publishedVersion}</span>}
                </td>
                <td>{a.tier}</td>
                <td className="small">{(a.tools ?? []).map((t: string) => <code key={t} style={{ marginRight: 6 }}>{t}</code>)}</td>
                <td className="small">{fmtDate(a.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {creating && (
        <Modal
          title="New agent"
          onClose={() => setCreating(false)}
          footer={
            <>
              <button disabled={drafting || description.trim().length < 10} onClick={draftWithAi} title="The model proposes a configuration; the platform validates it; nothing is saved until you create it">
                {drafting ? 'Drafting…' : 'Draft with AI'}
              </button>
              <button
                className="primary"
                disabled={!name.trim()}
                onClick={async () => {
                  try {
                    const spec = draft ? { ...draft.spec, name } : { name, instructions: description.trim() || 'Describe the job, the inputs and the expected output.' };
                    const a = await post('/api/agents', { workspaceId: ws, spec });
                    nav(`/agents/${a.id}`);
                  } catch (e) {
                    setError(e);
                  }
                }}
              >
                {draft ? 'Create from draft' : 'Create'}
              </button>
            </>
          }
        >
          <ErrorBox error={error} />
          <Field label="What should the agent do? (optional, for Draft with AI)">
            <textarea
              rows={3}
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
                setDraft(null);
              }}
              placeholder="e.g. Investigate weight discrepancies between carrier manifests and TMS bookings and create an exception"
            />
          </Field>
          {draft && (
            <div className="alert ok small">
              <div>
                <strong>Proposed:</strong> {draft.spec.model.tier} model, {draft.spec.limits.maxIterations} iterations, tools:{' '}
                {draft.spec.tools.length ? draft.spec.tools.map((t: string) => <code key={t} style={{ marginRight: 6 }}>{t}</code>) : 'none'}
              </div>
              {draft.warnings.map((w) => (
                <div key={w} className="muted">
                  ⚠ {w}
                </div>
              ))}
              <div className="muted">Review the instructions, tools and limits in the builder, test the draft, then publish.</div>
            </div>
          )}
          <Field label="Name">
            <input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
          </Field>
          <Field label="Workspace">
            <select value={ws} onChange={(e) => setWs(e.target.value)}>
              {me?.workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </Field>
        </Modal>
      )}
    </div>
  );
}
