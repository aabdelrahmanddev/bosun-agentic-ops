/**
 * OIDC authorization-code flow with PKCE for AUTH_MODE=oidc (Amazon Cognito hosted UI or the customer's IdP).
 * The SPA is a public client: no client secret. The ID token is the bearer credential; the organization is chosen
 * with the x-tenant-id header. Token refresh is not implemented in the POC: on expiry the API answers 401 and the
 * user signs in again (see docs/04-proof-of-concept.md, limitations).
 */
export interface OidcConfig {
  authorizeUrl: string;
  tokenUrl: string;
  clientId: string;
  scopes: string;
}

const VERIFIER = 'aop.pkce.verifier';
const STATE = 'aop.pkce.state';
const redirectUri = () => `${location.origin}/auth/callback`;

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function random(n = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(n)));
}

export async function beginLogin(cfg: OidcConfig): Promise<void> {
  const verifier = random(48);
  const state = random(16);
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  sessionStorage.setItem(VERIFIER, verifier);
  sessionStorage.setItem(STATE, state);
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: cfg.clientId,
    redirect_uri: redirectUri(),
    scope: cfg.scopes,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  location.assign(`${cfg.authorizeUrl}?${q}`);
}

/** If this page load is the IdP redirect, exchange the code for tokens and return the ID token. */
export async function completeLoginIfCallback(cfg: OidcConfig | undefined): Promise<string | null> {
  if (location.pathname !== '/auth/callback') return null;
  const params = new URLSearchParams(location.search);
  const code = params.get('code');
  const state = params.get('state');
  const verifier = sessionStorage.getItem(VERIFIER);
  const expected = sessionStorage.getItem(STATE);
  sessionStorage.removeItem(VERIFIER);
  sessionStorage.removeItem(STATE);
  history.replaceState(null, '', '/');
  if (!cfg || !code || !verifier || !state || state !== expected) throw new Error(params.get('error_description') ?? 'Sign-in failed: invalid or missing authorization response');
  const res = await fetch(cfg.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: cfg.clientId, code, redirect_uri: redirectUri(), code_verifier: verifier }),
  });
  if (!res.ok) throw new Error(`Sign-in failed: token endpoint answered ${res.status}`);
  const body = (await res.json()) as { id_token?: string };
  if (!body.id_token) throw new Error('Sign-in failed: no ID token returned');
  return body.id_token;
}
