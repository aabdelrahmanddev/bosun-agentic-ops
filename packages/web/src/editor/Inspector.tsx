import { Field, JsonEditor } from '../components/ui';
import { portsOf, type NodeTypeInfo, type WfNode } from './model';

export interface Lookups {
  agents: Array<{ id: string; name: string; publishedVersion: number | null }>;
  workflows: Array<{ id: string; name: string; publishedVersion: number | null; callableByAgents?: boolean }>;
  connections: Array<{ name: string; connectorId: string; connector?: { name: string; actions: Array<{ id: string; name: string; risk: string }> } }>;
}

const ROLES = ['approver', 'workspace_admin', 'operator', 'org_admin', 'org_owner'];

export function Inspector({
  node,
  spec,
  lookups,
  upstream,
  selfId,
  readOnly,
  onChange,
  onDelete,
}: {
  node: WfNode;
  spec?: NodeTypeInfo;
  lookups: Lookups;
  upstream: string[];
  selfId: string;
  readOnly: boolean;
  onChange(n: WfNode): void;
  onDelete(): void;
}) {
  const set = (key: string, value: unknown) => onChange({ ...node, config: { ...node.config, [key]: value } });
  const conn = lookups.connections.find((c) => c.name === node.config.connection);
  return (
    <fieldset disabled={readOnly} style={{ border: 'none', padding: 0, margin: 0 }} className="stack">
      <div>
        <div className="small muted">{spec?.label ?? node.type}</div>
        <div className="small muted">{spec?.description}</div>
      </div>
      <Field label="Name">
        <input value={node.name} onChange={(e) => onChange({ ...node, name: e.target.value })} />
      </Field>
      <Field label="Node id" hint="Referenced in expressions as nodes.<id>">
        <input value={node.id} disabled className="mono" />
      </Field>
      {(spec?.fields ?? []).map((f) => {
        const v = node.config[f.key];
        const label = `${f.label}${f.required ? ' *' : ''}`;
        switch (f.kind) {
          case 'textarea':
            return (
              <Field key={f.key} label={label} hint={f.help}>
                <textarea value={String(v ?? '')} onChange={(e) => set(f.key, e.target.value)} />
              </Field>
            );
          case 'number':
            return (
              <Field key={f.key} label={label} hint={f.help}>
                <input type="number" value={v === undefined ? '' : Number(v)} onChange={(e) => set(f.key, e.target.value === '' ? undefined : Number(e.target.value))} />
              </Field>
            );
          case 'boolean':
            return (
              <label key={f.key} className="check small">
                <input type="checkbox" checked={Boolean(v)} onChange={(e) => set(f.key, e.target.checked)} /> {f.label}
              </label>
            );
          case 'select':
            return (
              <Field key={f.key} label={label}>
                <select value={String(v ?? '')} onChange={(e) => set(f.key, e.target.value || undefined)}>
                  <option value="">—</option>
                  {(f.options ?? []).map((o) => (
                    <option key={o}>{o}</option>
                  ))}
                </select>
              </Field>
            );
          case 'list':
            return (
              <Field key={f.key} label={label} hint="Comma-separated">
                <input value={((v as string[]) ?? []).join(', ')} onChange={(e) => set(f.key, e.target.value.split(',').map((s) => s.trim()).filter(Boolean))} />
              </Field>
            );
          case 'agent':
            return (
              <Field key={f.key} label={label} hint="Workflows pin the agent's published version at publish time.">
                <select value={String(v ?? '')} onChange={(e) => set(f.key, e.target.value)}>
                  <option value="">Choose an agent…</option>
                  {lookups.agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} {a.publishedVersion ? `(v${a.publishedVersion})` : '(unpublished)'}
                    </option>
                  ))}
                </select>
              </Field>
            );
          case 'workflow':
            return (
              <Field key={f.key} label={label}>
                <select value={String(v ?? '')} onChange={(e) => set(f.key, e.target.value)}>
                  <option value="">Choose a workflow…</option>
                  {lookups.workflows
                    .filter((w) => w.id !== selfId)
                    .map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name} {w.publishedVersion ? `(v${w.publishedVersion})` : '(unpublished)'}
                      </option>
                    ))}
                </select>
              </Field>
            );
          case 'connection':
            return (
              <Field key={f.key} label={label} hint="Credentials stay in the secret store; only the connection name is stored here.">
                <select value={String(v ?? '')} onChange={(e) => onChange({ ...node, config: { ...node.config, connection: e.target.value, action: undefined } })}>
                  <option value="">Choose a connection…</option>
                  {lookups.connections
                    .filter((c) => node.type !== 'integration.http' || c.connectorId === 'http')
                    .map((c) => (
                      <option key={c.name} value={c.name}>
                        {c.name} ({c.connector?.name ?? c.connectorId})
                      </option>
                    ))}
                </select>
              </Field>
            );
          case 'action':
            return (
              <Field key={f.key} label={label}>
                <select value={String(v ?? '')} onChange={(e) => set(f.key, e.target.value)}>
                  <option value="">Choose an action…</option>
                  {(conn?.connector?.actions ?? []).map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} [{a.risk}]
                    </option>
                  ))}
                </select>
              </Field>
            );
          case 'role':
            return (
              <Field key={f.key} label={label}>
                <select value={String(v ?? 'approver')} onChange={(e) => set(f.key, e.target.value)}>
                  {ROLES.map((r) => (
                    <option key={r}>{r}</option>
                  ))}
                </select>
              </Field>
            );
          case 'json':
            return (
              <Field key={f.key} label={label} hint={f.help}>
                <JsonEditor value={v ?? (f.key === 'rules' ? [] : {})} onChange={(x) => set(f.key, x)} />
              </Field>
            );
          case 'expression':
          case 'text':
          default:
            return typeof v === 'string' || v === undefined ? (
              <Field key={f.key} label={label} hint={f.kind === 'expression' ? 'Literal or {{ expression }}' : f.help}>
                <input className={f.kind === 'expression' ? 'mono' : ''} value={String(v ?? '')} onChange={(e) => set(f.key, e.target.value)} />
              </Field>
            ) : (
              <Field key={f.key} label={label}>
                <JsonEditor value={v} onChange={(x) => set(f.key, x)} rows={4} />
              </Field>
            );
        }
      })}
      {upstream.length > 0 && (
        <div className="small muted">
          Available data: <code>trigger</code>, <code>vars</code>, {upstream.map((u) => <code key={u} style={{ marginRight: 4 }}>nodes.{u}</code>)}
        </div>
      )}
      {!spec?.isTrigger && (
        <details>
          <summary className="small">Error handling and retries</summary>
          <div className="stack" style={{ marginTop: 8 }}>
            <Field label="On error">
              <select value={node.onError ?? 'fail'} onChange={(e) => onChange({ ...node, onError: e.target.value as WfNode['onError'] })}>
                <option value="fail">Fail the run</option>
                <option value="continue">Record error and continue</option>
                <option value="route">Route to the "error" port</option>
              </select>
            </Field>
            <div className="row">
              <Field label="Max attempts">
                <input type="number" min={1} max={10} value={node.retry?.maxAttempts ?? (spec?.sideEffects ? 3 : 1)} onChange={(e) => onChange({ ...node, retry: { maxAttempts: Number(e.target.value), backoffMs: node.retry?.backoffMs ?? 2000 } })} />
              </Field>
              <Field label="Backoff (ms)">
                <input type="number" min={0} value={node.retry?.backoffMs ?? 2000} onChange={(e) => onChange({ ...node, retry: { maxAttempts: node.retry?.maxAttempts ?? 3, backoffMs: Number(e.target.value) } })} />
              </Field>
            </div>
            <div className="small muted">Ports: {portsOf(node, spec).join(', ') || 'none'}</div>
          </div>
        </details>
      )}
      {!readOnly && (
        <button className="danger" onClick={onDelete}>
          Delete node
        </button>
      )}
    </fieldset>
  );
}
