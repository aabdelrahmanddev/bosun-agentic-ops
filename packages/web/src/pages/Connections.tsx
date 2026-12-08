import { useState } from 'react';
import { get, post } from '../api';
import { ErrorBox, Field, JsonEditor, Modal, Status, fmtDate, useAsync } from '../components/ui';
import { useSession } from '../state';

/** Connections = connector + tenant credential (write-only) + config. Credentials are never displayed again. */
export function Connections() {
  const { can } = useSession();
  const list = useAsync(() => get('/api/connections'));
  const catalog = useAsync(() => get('/api/catalog/connectors'));
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<any>({ connectorId: '', name: '', credential: {}, config: {} });
  const [error, setError] = useState<unknown>();
  const connector = (catalog.data ?? []).find((c: any) => c.id === form.connectorId);
  return (
    <div>
      <div className="page-head">
        <h1>Connections</h1>
        <span className="spacer" />
        {can('connection:manage') && (
          <button className="primary" onClick={() => setOpen(true)}>
            Add connection
          </button>
        )}
      </div>
      <ErrorBox error={list.error} />
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Connector</th>
            <th>Actions</th>
            <th>Credential</th>
            <th>Status</th>
            <th>Created</th>
          </tr>
        </thead>
        <tbody>
          {(list.data ?? []).map((c: any) => (
            <tr key={c.id}>
              <td>
                <code>{c.name}</code>
              </td>
              <td>{c.connector?.name}</td>
              <td className="small">
                {(c.connector?.actions ?? []).map((a: any) => (
                  <span key={a.id} className={`badge ${a.risk === 'destructive' ? 'bad' : a.risk === 'write' ? 'warn' : ''}`} style={{ marginRight: 4 }}>
                    {a.id}
                  </span>
                ))}
              </td>
              <td>{c.hasCredential ? <span className="badge ok">stored (write-only)</span> : <span className="badge">none</span>}</td>
              <td>
                <Status s={c.status} />
              </td>
              <td className="small">{fmtDate(c.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {open && (
        <Modal
          title="Add connection"
          onClose={() => setOpen(false)}
          footer={
            <button
              className="primary"
              onClick={async () => {
                try {
                  await post('/api/connections', form);
                  setOpen(false);
                  await list.reload();
                } catch (e) {
                  setError(e);
                }
              }}
            >
              Save
            </button>
          }
        >
          <ErrorBox error={error} />
          <Field label="Connector">
            <select value={form.connectorId} onChange={(e) => setForm({ ...form, connectorId: e.target.value, credential: {} })}>
              <option value="">Choose…</option>
              {(catalog.data ?? []).map((c: any) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.category})
                </option>
              ))}
            </select>
          </Field>
          <Field label="Name" hint="Used in workflows and agent tools as <name>.<action>">
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="mono" />
          </Field>
          {connector?.auth.fields.map((f: string) => (
            <Field key={f} label={`Credential: ${f}`} hint="Stored encrypted in the secret store; never returned by the API, never shown to models.">
              <input type="password" autoComplete="off" value={form.credential[f] ?? ''} onChange={(e) => setForm({ ...form, credential: { ...form.credential, [f]: e.target.value } })} />
            </Field>
          ))}
          {connector?.id === 'http' && (
            <Field label="Config (baseUrl, allowedHosts)">
              <JsonEditor value={form.config} onChange={(v) => setForm({ ...form, config: v })} rows={4} />
            </Field>
          )}
        </Modal>
      )}
    </div>
  );
}
