import { useCallback, useState } from 'react';
import { Suspense } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { get } from '../api';
import { usePoll } from '../components/ui';
import { useSession } from '../state';

export function Layout() {
  const { me, logout, switchTenant, workspaceId, setWorkspaceId, can } = useSession();
  const location = useLocation();
  const [pending, setPending] = useState(0);
  const refreshPending = useCallback(() => {
    if (!can('approval:read')) return;
    get<unknown[]>('/api/approvals?status=pending').then((a) => setPending(a.length)).catch(() => undefined);
  }, [can]);
  usePoll(refreshPending, true, 4000);
  if (!me) return null;
  const nav = (to: string, label: string, extra?: React.ReactNode) => (
    <NavLink to={to} className={({ isActive }) => (isActive ? 'active' : '')}>
      <span>{label}</span>
      {extra}
    </NavLink>
  );
  return (
    <div className="app">
      <aside className="sidebar">
        <div className="logo">
          <img src="/favicon.svg" width={20} height={20} alt="" /> Agentic Ops
        </div>
        <div className="section">Build</div>
        {nav('/workflows', 'Workflows')}
        {nav('/agents', 'Agents')}
        {nav('/connections', 'Connections')}
        {nav('/knowledge', 'Knowledge')}
        <div className="section">Operate</div>
        {nav('/runs', 'Runs')}
        {nav('/approvals', 'Approvals', pending ? <span className="count">{pending}</span> : null)}
        <div className="section">Govern</div>
        {nav('/policies', 'Policies')}
        {nav('/governance', 'Governance')}
        {nav('/members', 'Members')}
        {nav('/usage', 'Usage & audit')}
        {nav('/dev', 'Demo tools')}
      </aside>
      <div className="main">
        <header className="topbar">
          <select value={me.tenant.id} onChange={(e) => switchTenant(e.target.value)} style={{ width: 260 }} aria-label="Organization">
            {me.organizations.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
          <select value={workspaceId ?? ''} onChange={(e) => setWorkspaceId(e.target.value || null)} style={{ width: 200 }} aria-label="Workspace">
            <option value="">All workspaces</option>
            {me.workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
          <span className="badge">{me.tenant.plan}</span>
          <span className="badge" title="isolation tier / region / cell">
            {me.tenant.isolationTier} · {me.tenant.dataRegion} · {me.tenant.cell}
          </span>
          <span className="spacer" />
          <span className="small">
            {me.principal.displayName} <span className="badge info">{me.principal.orgRole}</span>
          </span>
          <button className="ghost" onClick={logout}>
            Sign out
          </button>
        </header>
        <main className="content">
          <ErrorBoundary key={location.pathname}>
            <Suspense fallback={<div className="muted">Loading…</div>}>
              <Outlet />
            </Suspense>
          </ErrorBoundary>
        </main>
      </div>
    </div>
  );
}
