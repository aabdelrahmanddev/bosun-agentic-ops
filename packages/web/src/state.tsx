import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { get, getToken, post, setTenantHeader, setToken } from './api';
import { beginLogin, completeLoginIfCallback, type OidcConfig } from './oidc';

export interface Me {
  principal: { userId: string; tenantId: string; email: string; displayName: string; orgRole: string; workspaceRoles: Record<string, string[]>; attributes: Record<string, unknown> };
  permissions: string[];
  workspacePermissions: Record<string, string[]>;
  organizations: Array<{ id: string; name: string; slug: string; role: string; plan: string }>;
  tenant: { id: string; name: string; slug: string; plan: string; isolationTier: string; dataRegion: string; cell: string };
  workspaces: Array<{ id: string; name: string; slug: string }>;
}

export interface Meta {
  authMode: 'dev' | 'oidc';
  modelProvider: string;
  oidc?: OidcConfig;
}

interface Session {
  me: Me | null;
  meta: Meta | null;
  authError: unknown;
  loading: boolean;
  workspaceId: string | null;
  setWorkspaceId(id: string | null): void;
  /** dev: pick a demo identity; oidc: redirect to the IdP (arguments ignored). */
  login(email?: string, tenantId?: string): Promise<void>;
  logout(): void;
  switchTenant(tenantId: string): Promise<void>;
  refresh(): Promise<void>;
  /** UI hint only: the API enforces every permission again. */
  can(permission: string, workspaceId?: string | null): boolean;
}

const Ctx = createContext<Session>(null as never);
export const useSession = () => useContext(Ctx);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [authError, setAuthError] = useState<unknown>();
  const [loading, setLoading] = useState(true);
  const [workspaceId, setWorkspaceId] = useState<string | null>(() => localStorage.getItem('aop.ws'));

  const refresh = useCallback(async () => {
    if (!getToken()) {
      setMe(null);
      setLoading(false);
      return;
    }
    try {
      const m = await get<Me>('/api/me');
      setMe(m);
      if (workspaceId && !m.workspaces.some((w) => w.id === workspaceId)) setWorkspaceId(null);
    } catch {
      setMe(null);
    } finally {
      setLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    (async () => {
      try {
        const m = await get<Meta>('/api/meta');
        setMeta(m);
        if (m.authMode === 'oidc') {
          const idToken = await completeLoginIfCallback(m.oidc);
          if (idToken) setToken(idToken);
        }
      } catch (e) {
        setAuthError(e);
      }
      await refresh();
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (workspaceId) localStorage.setItem('aop.ws', workspaceId);
    else localStorage.removeItem('aop.ws');
  }, [workspaceId]);

  const session: Session = {
    me,
    meta,
    authError,
    loading,
    workspaceId,
    setWorkspaceId,
    async login(email, tenantId) {
      if (meta?.authMode === 'oidc') {
        if (!meta.oidc) throw new Error('OIDC is not configured (OIDC_AUTHORIZE_URL, OIDC_TOKEN_URL, OIDC_CLIENT_ID)');
        return beginLogin(meta.oidc);
      }
      const r = await post<{ token: string }>('/api/auth/dev-login', { email, tenantId });
      setToken(r.token);
      setWorkspaceId(null);
      await refresh();
    },
    logout() {
      setToken(null);
      setTenantHeader(null);
      setMe(null);
    },
    async switchTenant(tenantId) {
      const r = await post<{ token: string | null }>('/api/auth/switch-tenant', { tenantId });
      if (r.token) setToken(r.token);
      else setTenantHeader(tenantId);
      setWorkspaceId(null);
      await refresh();
    },
    refresh,
    can: (perm, ws) => {
      if (!me) return false;
      if (me.permissions.includes(perm)) return true;
      const scope = ws === undefined ? workspaceId : ws;
      if (scope) return Boolean(me.workspacePermissions[scope]?.includes(perm));
      return Object.values(me.workspacePermissions).some((ps) => ps.includes(perm));
    },
  };
  return <Ctx.Provider value={session}>{children}</Ctx.Provider>;
}
