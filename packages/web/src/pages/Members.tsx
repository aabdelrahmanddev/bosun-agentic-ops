import { useState } from 'react';
import { get, patch, post } from '../api';
import { ErrorBox, Field, Status, fmtDate, useAsync } from '../components/ui';
import { useSession } from '../state';

const ROLES = ['org_owner', 'org_admin', 'workspace_admin', 'agent_builder', 'workflow_builder', 'operator', 'approver', 'viewer'];

export function Members() {
  const { me, can } = useSession();
  const data = useAsync(() => get('/api/members'));
  const [invite, setInvite] = useState({ email: '', role: 'viewer', workspaceId: '' });
  const [created, setCreated] = useState<any>();
  const [error, setError] = useState<unknown>();
  const wsName = (id: string) => me?.workspaces.find((w) => w.id === id)?.name ?? id;
  return (
    <div className="stack">
      <div className="page-head">
        <h1>Members</h1>
      </div>
      <ErrorBox error={error ?? data.error} />
      <table>
        <thead>
          <tr>
            <th>Person</th>
            <th>Organization role</th>
            <th>Workspace roles</th>
            <th>Attributes (ABAC)</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {(data.data?.members ?? []).map((m: any) => (
            <tr key={m.userId}>
              <td>
                {m.displayName}
                <div className="small muted">{m.email}</div>
              </td>
              <td>
                {can('member:manage') && m.userId !== me?.principal.userId ? (
                  <select value={m.role} onChange={(e) => patch(`/api/members/${m.userId}`, { role: e.target.value }).then(data.reload).catch(setError)}>
                    {ROLES.map((r) => (
                      <option key={r}>{r}</option>
                    ))}
                  </select>
                ) : (
                  <span className="badge info">{m.role}</span>
                )}
              </td>
              <td className="small">{m.workspaceRoles.map((w: any) => <div key={w.workspaceId + w.role}>{wsName(w.workspaceId)}: {w.role}</div>)}</td>
              <td className="small mono">{Object.keys(m.attributes ?? {}).length ? JSON.stringify(m.attributes) : '—'}</td>
              <td>
                <Status s={m.status} />
                {can('member:manage') && m.userId !== me?.principal.userId && (
                  <button className="ghost small" onClick={() => patch(`/api/members/${m.userId}`, { status: m.status === 'active' ? 'suspended' : 'active' }).then(data.reload).catch(setError)}>
                    {m.status === 'active' ? 'Suspend' : 'Reactivate'}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {can('member:invite') && (
        <div className="card stack" style={{ maxWidth: 560 }}>
          <h2>Invite</h2>
          <div className="row">
            <Field label="Email">
              <input value={invite.email} onChange={(e) => setInvite({ ...invite, email: e.target.value })} />
            </Field>
            <Field label="Role">
              <select value={invite.role} onChange={(e) => setInvite({ ...invite, role: e.target.value })}>
                {ROLES.map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </Field>
            <Field label="Scope">
              <select value={invite.workspaceId} onChange={(e) => setInvite({ ...invite, workspaceId: e.target.value })}>
                <option value="">Whole organization</option>
                {me?.workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <button className="primary" onClick={() => post('/api/members/invite', { ...invite, workspaceId: invite.workspaceId || null }).then((r) => { setCreated(r); return data.reload(); }).catch(setError)}>
            Create invitation
          </button>
          {created && (
            <div className="alert info small">
              Invitation link (shown once; normally delivered by email): <code style={{ wordBreak: 'break-all' }}>{created.acceptUrl}</code>
            </div>
          )}
          <div className="small muted">You can only grant roles whose permissions you hold yourself.</div>
        </div>
      )}
      {(data.data?.invitations ?? []).length > 0 && (
        <div className="card">
          <h3>Open invitations</h3>
          {data.data.invitations.map((i: any) => (
            <div key={i.id} className="small">
              {i.email} · {i.role} · expires {fmtDate(i.expiresAt)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
