import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError } from '../api';

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<Error | undefined>();
  const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const reload = useCallback(async () => {
    setLoading(true);
    try {
      setData(await fnRef.current());
      setError(undefined);
    } catch (e) {
      setError(e as Error);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void reload();
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  return { data, error, loading, reload, setData };
}

/** Polls while `active` is true (run views, approvals inbox). */
export function usePoll(fn: () => void, active: boolean, ms = 1500) {
  useEffect(() => {
    if (!active) return;
    const t = setInterval(fn, ms);
    return () => clearInterval(t);
  }, [active, fn, ms]);
}

export function ErrorBox({ error }: { error?: unknown }) {
  if (!error) return null;
  const e = error as ApiError;
  const details = Array.isArray(e.details) ? (e.details as Array<{ message?: string; nodeId?: string }>) : undefined;
  return (
    <div className="alert error">
      <strong>{e.code ?? 'Error'}</strong>: {e.message}
      {details && (
        <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
          {details.slice(0, 12).map((d, i) => (
            <li key={i}>
              {d.nodeId ? <code>{d.nodeId}</code> : null} {d.message ?? JSON.stringify(d)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const STATUS_CLASS: Record<string, string> = {
  succeeded: 'ok', completed: 'ok', published: 'ok', approved: 'ok', executed: 'ok', active: 'ok', allow: 'ok', ok: 'ok',
  failed: 'bad', rejected: 'bad', denied: 'bad', deny: 'bad', cancelled: 'bad', suspended: 'bad', error: 'bad', budget_exceeded: 'bad',
  waiting: 'wait', pending: 'wait', pending_approval: 'wait', require_approval: 'wait',
  running: 'info', queued: 'info', draft: 'warn', expired: 'warn', skipped: '',
};
export const Status = ({ s }: { s?: string | null }) => <span className={`badge ${STATUS_CLASS[s ?? ''] ?? ''}`}>{s ?? '—'}</span>;

export function Json({ value, max = 360 }: { value: unknown; max?: number }) {
  return (
    <pre className="json" style={{ maxHeight: max }}>
      {value === undefined ? '—' : JSON.stringify(value, null, 2)}
    </pre>
  );
}

export function Modal({ title, children, onClose, footer }: { title: string; children: ReactNode; onClose(): void; footer?: ReactNode }) {
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-label={title}>
        <div className="row">
          <h2 style={{ margin: 0 }}>{title}</h2>
          <span style={{ flex: 1 }} />
          <button className="ghost" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        {children}
        {footer && <div className="row" style={{ justifyContent: 'flex-end' }}>{footer}</div>}
      </div>
    </div>
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <em className="small">{hint}</em>}
    </label>
  );
}

export function Tabs<T extends string>({ value, onChange, tabs }: { value: T; onChange: (v: NoInfer<T>) => void; tabs: Array<[NoInfer<T>, string]> }) {
  return (
    <div className="tabs">
      {tabs.map(([k, label]) => (
        <button key={k} className={value === k ? 'active' : ''} onClick={() => onChange(k)}>
          {label}
        </button>
      ))}
    </div>
  );
}

export const Empty = ({ children }: { children: ReactNode }) => <div className="empty">{children}</div>;

export const fmtDate = (s?: string | null) => (s ? new Date(s).toLocaleString() : '—');
export const fmtUsd = (n?: number | null) => `$${(n ?? 0).toFixed(4)}`;
export const short = (id?: string | null) => (id ? id.slice(0, 8) : '—');

/** JSON text area with parse feedback. */
export function JsonEditor({ value, onChange, rows = 8 }: { value: unknown; onChange(v: unknown): void; rows?: number }) {
  const [text, setText] = useState(() => JSON.stringify(value ?? {}, null, 2));
  const [bad, setBad] = useState(false);
  const last = useRef(value);
  useEffect(() => {
    if (value !== last.current) {
      last.current = value;
      setText(JSON.stringify(value ?? {}, null, 2));
    }
  }, [value]);
  return (
    <>
      <textarea
        className="code"
        rows={rows}
        value={text}
        style={bad ? { borderColor: 'var(--bad)' } : undefined}
        onChange={(e) => {
          setText(e.target.value);
          try {
            const v = JSON.parse(e.target.value);
            last.current = v;
            setBad(false);
            onChange(v);
          } catch {
            setBad(true);
          }
        }}
      />
      {bad && <span className="small" style={{ color: 'var(--bad)' }}>Invalid JSON (not saved)</span>}
    </>
  );
}
