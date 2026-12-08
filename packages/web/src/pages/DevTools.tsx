import { useState } from 'react';
import { Link } from 'react-router-dom';
import { get, post } from '../api';
import { ErrorBox, Json, Tabs, useAsync } from '../components/ui';
import { useSession } from '../state';

/** Demo helpers (dev mode only): start demo runs with sample payloads, inject faults, inspect the sandbox SaaS systems. */
export function DevTools() {
  const { can } = useSession();
  const samples = useAsync(() => get('/api/dev/samples'));
  const workflows = useAsync(() => get('/api/workflows'));
  const sandbox = useAsync(() => get('/api/dev/sandbox'));
  const [faults, setFaults] = useState<any>();
  const [started, setStarted] = useState<string>();
  const [error, setError] = useState<unknown>();
  const [tab, setTab] = useState<string>('');
  const manifestWf = (workflows.data ?? []).find((w: any) => w.triggerType === 'trigger.webhook' && w.publishedVersion);
  const emailWf = (workflows.data ?? []).find((w: any) => w.triggerType === 'trigger.email' && w.publishedVersion);
  const start = (wf: any, payload: unknown) =>
    post(`/api/workflows/${wf.id}/run`, { payload })
      .then((r) => setStarted(r.runId))
      .catch(setError);
  const toggle = (body: unknown) => post('/api/dev/faults', body).then(setFaults).catch(setError);
  const systems = Object.keys(sandbox.data ?? {});
  return (
    <div className="stack">
      <div className="page-head">
        <h1>Demo tools</h1>
        <span className="badge warn">dev mode only</span>
      </div>
      <ErrorBox error={error} />
      {started && (
        <div className="alert ok">
          Run started: <Link to={`/runs/${started}`}>{started.slice(0, 8)} →</Link>
        </div>
      )}
      <div className="grid2">
        <div className="card stack">
          <h2>Start a demo run</h2>
          {manifestWf &&
            samples.data?.manifests.map((s: any) => (
              <button key={s.label} onClick={() => start(manifestWf, s.payload)}>
                ▶ {manifestWf.name}: {s.label}
              </button>
            ))}
          {emailWf &&
            samples.data?.emails.map((s: any) => (
              <button key={s.label} onClick={() => start(emailWf, s.payload)}>
                ▶ {emailWf.name}: {s.label}
              </button>
            ))}
          {!manifestWf && !emailWf && <div className="muted">No published demo workflow in this organization.</div>}
        </div>
        {can('tenant:manage') && (
          <div className="card stack">
            <h2>Failure injection</h2>
            <div className="small muted">Affects this local server process (all tenants). Use it to watch retries, fail-closed policy and degraded context.</div>
            <div className="row">
              <button onClick={() => toggle({ modelsDown: true })}>Models down</button>
              <button onClick={() => toggle({ modelsDown: false })}>Models up</button>
            </div>
            <div className="row">
              <button onClick={() => toggle({ policyStoreDown: true })}>Policy store down</button>
              <button onClick={() => toggle({ policyStoreDown: false })}>Policy store up</button>
            </div>
            <div className="row">
              <button onClick={() => toggle({ contextDown: true })}>Knowledge down</button>
              <button onClick={() => toggle({ contextDown: false })}>Knowledge up</button>
            </div>
            <div className="row">
              <button onClick={() => toggle({ secretStoreDown: true })}>Secret store down</button>
              <button onClick={() => toggle({ secretStoreDown: false })}>Secret store up</button>
            </div>
            <div className="row">
              <button onClick={() => toggle({ connectorFault: { connector: 'tms', action: 'get_shipment', count: 2 } })}>TMS get_shipment: fail next 2 calls</button>
            </div>
            {faults && <Json value={faults} max={160} />}
          </div>
        )}
      </div>
      <div className="card">
        <div className="row">
          <h2 style={{ margin: 0 }}>Sandbox systems behind your connections</h2>
          <button className="ghost" onClick={() => sandbox.reload()}>
            Refresh
          </button>
        </div>
        {systems.length > 0 && <Tabs value={tab || systems[0]} onChange={setTab} tabs={systems.map((s) => [s, s] as [string, string])} />}
        {systems.length > 0 && <Json value={sandbox.data[tab || systems[0]]} max={480} />}
      </div>
    </div>
  );
}
