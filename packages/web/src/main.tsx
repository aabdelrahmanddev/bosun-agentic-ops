import { StrictMode, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import '@xyflow/react/dist/style.css';
import './styles.css';
import { SessionProvider, useSession } from './state';
import { Layout } from './pages/Layout';
import { Login } from './pages/Login';
import { Workflows } from './pages/Workflows';
import { Agents } from './pages/Agents';
import { AgentEditor } from './pages/AgentEditor';
import { Runs } from './pages/Runs';
import { Approvals } from './pages/Approvals';
import { Connections } from './pages/Connections';
import { Policies } from './pages/Policies';
import { Governance } from './pages/Governance';
import { Knowledge } from './pages/Knowledge';
import { Members } from './pages/Members';
import { Usage } from './pages/Usage';
import { DevTools } from './pages/DevTools';

// React Flow is the heaviest dependency and only the editor and run-detail routes render a graph.
const WorkflowEditor = lazy(() => import('./editor/WorkflowEditor').then((m) => ({ default: m.WorkflowEditor })));
const RunDetail = lazy(() => import('./pages/RunDetail').then((m) => ({ default: m.RunDetail })));

function Routed() {
  const { me, loading } = useSession();
  if (loading) return <div className="empty">Loading…</div>;
  if (!me) return <Login />;
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Navigate to="/workflows" replace />} />
        <Route path="workflows" element={<Workflows />} />
        <Route path="workflows/:id" element={<WorkflowEditor />} />
        <Route path="agents" element={<Agents />} />
        <Route path="agents/:id" element={<AgentEditor />} />
        <Route path="runs" element={<Runs />} />
        <Route path="runs/:id" element={<RunDetail />} />
        <Route path="approvals" element={<Approvals />} />
        <Route path="connections" element={<Connections />} />
        <Route path="policies" element={<Policies />} />
        <Route path="governance" element={<Governance />} />
        <Route path="knowledge" element={<Knowledge />} />
        <Route path="members" element={<Members />} />
        <Route path="usage" element={<Usage />} />
        <Route path="dev" element={<DevTools />} />
        <Route path="*" element={<Navigate to="/workflows" replace />} />
      </Route>
    </Routes>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SessionProvider>
      <BrowserRouter>
        <Routed />
      </BrowserRouter>
    </SessionProvider>
  </StrictMode>,
);
