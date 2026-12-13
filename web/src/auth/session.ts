import { UserManager, WebStorageStateStore } from 'oidc-client-ts';
import type { RuntimeConfig } from './config.ts';

/** What the app needs from sign-in. Production uses Amazon Cognito through OIDC; the preview has its own. */
export interface AuthSession {
  /**
   * The Cognito access token to send to the API as the bearer token, renewed if it has run out. `undefined` when
   * signed out. Never the ID token: the API verifies `token_use: access` (D-022).
   */
  getAccessToken(): Promise<string | undefined>;
  isSignedIn(): Promise<boolean>;
  /** Leaves the app for the identity provider's sign-in page. `returnTo` is the path to come back to. */
  signIn(returnTo: string): Promise<void>;
  /** Finishes the redirect back from the identity provider. Resolves to the path to show. */
  completeSignIn(): Promise<string>;
  signOut(): Promise<void>;
}

export const CALLBACK_PATH = '/auth/callback';

/** Only a path inside the app is accepted as a place to return to. */
export function safeReturnPath(value: unknown): string {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') ? value : '/';
}

/**
 * Sign-in with the authorization code flow and PKCE. Tokens and the flow's state are kept in session
 * storage: they end with the tab and never reach local storage.
 */
export function createOidcSession(config: RuntimeConfig, origin: string): AuthSession {
  const storage = () => new WebStorageStateStore({ store: window.sessionStorage });
  const manager = new UserManager({
    authority: config.oidc.authority,
    client_id: config.oidc.clientId,
    redirect_uri: `${origin}${CALLBACK_PATH}`,
    response_type: 'code',
    scope: config.oidc.scope,
    userStore: storage(),
    stateStore: storage(),
    automaticSilentRenew: false,
  });

  /** The stored user, renewed with the refresh token when the access token has run out. */
  const currentUser = async () => {
    const user = await manager.getUser();
    if (user === null || !user.expired) {
      return user;
    }
    if (user.refresh_token === undefined) {
      await manager.removeUser();
      return null;
    }
    try {
      return await manager.signinSilent();
    } catch {
      // The refresh token was refused: the session is over, and the person signs in again.
      await manager.removeUser();
      return null;
    }
  };

  return {
    async getAccessToken() {
      // The access token, not `id_token`: it is the credential for a resource server, and the one Cognito revokes.
      return (await currentUser())?.access_token;
    },
    async isSignedIn() {
      return (await currentUser()) !== null;
    },
    async signIn(returnTo) {
      await manager.signinRedirect({ state: { returnTo: safeReturnPath(returnTo) } });
    },
    async completeSignIn() {
      const user = await manager.signinRedirectCallback();
      const state: unknown = user.state;
      const returnTo =
        typeof state === 'object' && state !== null && 'returnTo' in state ? state.returnTo : '/';
      return safeReturnPath(returnTo);
    },
    async signOut() {
      await manager.removeUser();
      if (config.oidc.signOutUrl !== undefined) {
        window.location.assign(config.oidc.signOutUrl);
      }
    },
  };
}
