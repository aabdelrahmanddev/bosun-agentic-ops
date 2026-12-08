import { useState } from 'react';
import { get } from '../api';
import { ErrorBox, useAsync } from '../components/ui';
import { useSession } from '../state';

interface DevUser {
  email: string;
  displayName: string;
  tenantName: string;
  tenantId: string;
  role: string;
}

/** Dev-mode login: pick a demo identity. Production uses the organization's IdP (OIDC / Amazon Cognito). */
export function Login() {
  const { login, meta, authError } = useSession();
  if (meta?.authMode === 'oidc') return <OidcLogin onLogin={() => login()} error={authError} />;
  return <DevLogin />;
}

function OidcLogin({ onLogin, error: initial }: { onLogin(): Promise<void>; error: unknown }) {
  const [error, setError] = useState<unknown>(initial);
  return (
    <div className="login">
      <h1 style={{ marginBottom: 6 }}>Agentic Operations Platform</h1>
      <p className="muted">Sign in with your organization account.</p>
      <ErrorBox error={error} />
      <button className="primary" style={{ marginTop: 16 }} onClick={() => onLogin().catch(setError)}>
        Sign in
      </button>
    </div>
  );
}

function DevLogin() {
  const { login } = useSession();
  const users = useAsync(() => get<DevUser[]>('/api/auth/dev-users'));
  const [error, setError] = useState<unknown>();
  const byTenant = new Map<string, DevUser[]>();
  for (const u of users.data ?? []) byTenant.set(u.tenantName, [...(byTenant.get(u.tenantName) ?? []), u]);
  return (
    <div className="login">
      <h1 style={{ marginBottom: 6 }}>Agentic Operations Platform</h1>
      <p className="muted">Local demo. Choose an identity; each organization is an isolated tenant. Roles are enforced by the API, not by this screen.</p>
      <ErrorBox error={error ?? users.error} />
      <div className="grid2" style={{ marginTop: 16 }}>
        {[...byTenant.entries()].map(([tenant, list]) => (
          <div key={tenant} className="card tenant">
            <h2>{tenant}</h2>
            {list.map((u) => (
              <div
                key={u.email + u.tenantId}
                className="user"
                onClick={() => login(u.email, u.tenantId).catch(setError)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => e.key === 'Enter' && login(u.email, u.tenantId).catch(setError)}
              >
                <div>
                  <div>{u.displayName}</div>
                  <div className="small muted">{u.email}</div>
                </div>
                <span className="badge info">{u.role}</span>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
