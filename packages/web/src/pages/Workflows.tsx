import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { get, post } from '../api';
import { Empty, ErrorBox, Field, Modal, Status, fmtDate, useAsync } from '../components/ui';
import { useSession } from '../state';

export function Workflows() {
  const { workspaceId, me, can } = useSession();
  const nav = useNavigate();
  const list = useAsync(() => get(`/api/workflows${workspaceId ? `?workspaceId=${workspaceId}` : ''}`), [workspaceId]);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [ws, setWs] = useState(workspaceId ?? me?.workspaces[0]?.id ?? '');
  const [error, setError] = useState<unknown>();
  const wsName = (id: string) => me?.workspaces.find((w) => w.id === id)?.name ?? '—';
  return (
    <div>
      <div className="page-head">
        <h1>Workflows</h1>
        <span className="spacer" />
        {can('workflow:write') && (
          <button className="primary" onClick={() => setCreating(true)}>
            New workflow
          </button>
        )}
      </div>
      <ErrorBox error={list.error} />
      {list.data?.length === 0 ? (
        <Empty>No workflows in this workspace yet.</Empty>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Workspace</th>
              <th>Trigger</th>
              <th>Status</th>
              <th>Nodes</th>
              <th>Runs</th>
              <th>Last run</th>
            </tr>
          </thead>
          <tbody>
            {(list.data ?? []).map((w: any) => (
              <tr key={w.id} className="clickable" onClick={() => nav(`/workflows/${w.id}`)}>
                <td>
                  <strong>{w.name}</strong>
                  <div className="small muted">{w.description}</div>
                </td>
                <td>{wsName(w.workspaceId)}</td>
                <td>
                  <code>{w.triggerType}</code>
                </td>
                <td>
                  <Status s={w.status} /> {w.publishedVersion && <span className="badge">v{w.publishedVersion}</span>} {w.callableByAgents && <span className="badge info">agent tool</span>}
                </td>
                <td>{w.nodeCount}</td>
                <td>{w.runCount}</td>
                <td className="small">{fmtDate(w.lastRunAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {creating && (
        <Modal
          title="New workflow"
          onClose={() => setCreating(false)}
          footer={
            <button
              className="primary"
              onClick={async () => {
                try {
                  const w = await post('/api/workflows', { workspaceId: ws, name });
                  nav(`/workflows/${w.id}`);
                } catch (e) {
                  setError(e);
                }
              }}
            >
              Create
            </button>
          }
        >
          <ErrorBox error={error} />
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
