import { Json, Status } from './ui';

/** Agent execution trace: context retrieval, model calls, tool calls with policy outcome, guardrails, final answer. */
export function Trace({ steps }: { steps: any[] }) {
  if (!steps?.length) return <div className="muted small">No steps recorded.</div>;
  return (
    <div className="timeline">
      {steps.map((s, i) => (
        <div key={i} className="step">
          <div className="row small">
            <span className="badge info">{s.kind}</span>
            {s.kind === 'model' && (
              <span>
                iteration {s.iteration} · <code>{s.modelId}</code> {s.fallbackUsed && <span className="badge warn">fallback</span>} · {s.inputTokens}+{s.outputTokens} tokens · ${s.costUsd?.toFixed(5)} · {s.latencyMs} ms
              </span>
            )}
            {s.kind === 'tool' && (
              <span>
                <code>{s.toolRef}</code> <Status s={s.status} />
              </span>
            )}
            {s.kind === 'context' && (
              <span>
                {s.count} snippet(s) {s.degraded && <span className="badge warn">degraded: {s.error}</span>} {s.sources?.join(', ')}
              </span>
            )}
            {s.kind === 'guardrail' && <span style={{ color: 'var(--bad)' }}>{s.message}</span>}
          </div>
          {s.kind === 'model' && s.text && <div className="small muted" style={{ marginTop: 4 }}>{s.text}</div>}
          {s.kind === 'model' && s.toolCalls?.length > 0 && <div className="small" style={{ marginTop: 4 }}>requests: {s.toolCalls.map((c: any) => <code key={c.name} style={{ marginRight: 6 }}>{c.name}</code>)}</div>}
          {s.kind === 'tool' && (
            <details style={{ marginTop: 4 }}>
              <summary className="small">input / result</summary>
              <Json value={{ input: s.input, result: s.detail }} max={220} />
            </details>
          )}
          {s.kind === 'final' && <Json value={s.output} max={260} />}
        </div>
      ))}
    </div>
  );
}
