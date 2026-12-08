import { useState } from 'react';
import { get, post } from '../api';
import { ErrorBox, Field, fmtDate, useAsync } from '../components/ui';
import { useSession } from '../state';

/** Tenant knowledge used for agent context (POC: Postgres full-text search; production adapter: AWS Context / Bedrock Knowledge Bases). */
export function Knowledge() {
  const { can, workspaceId } = useSession();
  const list = useAsync(() => get('/api/knowledge'));
  const [form, setForm] = useState({ title: '', body: '', tags: '' });
  const [error, setError] = useState<unknown>();
  return (
    <div className="stack">
      <div className="page-head">
        <h1>Knowledge</h1>
      </div>
      <ErrorBox error={error ?? list.error} />
      <div className="grid2">
        <div className="stack">
          {(list.data ?? []).map((k: any) => (
            <div key={k.id} className="card">
              <div className="row">
                <strong>{k.title}</strong>
                {k.tags.map((t: string) => (
                  <span key={t} className="badge">
                    {t}
                  </span>
                ))}
                <span style={{ flex: 1 }} />
                <span className="small muted">kb:{k.source} · {fmtDate(k.createdAt)}</span>
              </div>
              <p className="small" style={{ marginBottom: 0 }}>{k.body}</p>
            </div>
          ))}
        </div>
        {can('knowledge:write') && (
          <div className="card stack">
            <h2>Add document</h2>
            <Field label="Title">
              <input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
            </Field>
            <Field label="Content">
              <textarea rows={8} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} />
            </Field>
            <Field label="Tags (comma-separated)">
              <input value={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.value })} />
            </Field>
            <button
              className="primary"
              onClick={() =>
                post('/api/knowledge', { title: form.title, body: form.body, tags: form.tags.split(',').map((s) => s.trim()).filter(Boolean), workspaceId })
                  .then(() => {
                    setForm({ title: '', body: '', tags: '' });
                    return list.reload();
                  })
                  .catch(setError)
              }
            >
              Add
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
