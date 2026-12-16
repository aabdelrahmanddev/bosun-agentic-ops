import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchTransport } from '../src/api/transport.ts';
import { createOidcSession } from '../src/auth/session.ts';

/** What the identity provider's library holds for the signed-in person: both tokens, as Cognito issues them. */
const stored = vi.hoisted(() => ({
  access_token: 'access-token-for-the-api',
  id_token: 'id-token-for-the-client',
  refresh_token: 'refresh-token',
  expired: false,
  state: undefined,
}));

vi.mock('oidc-client-ts', () => ({
  UserManager: class {
    getUser = () => Promise.resolve(stored);
    removeUser = () => Promise.resolve();
    signinSilent = () => Promise.resolve(stored);
  },
  WebStorageStateStore: class {},
}));

const config = {
  stage: 'test',
  apiBaseUrl: 'https://api.example.test',
  oidc: { authority: 'https://cognito.example.test/pool', clientId: 'web-client', scope: 'openid email' },
};

describe('the sign-in session (D-022)', () => {
  beforeEach(() => {
    stored.expired = false;
  });

  it('sends the Cognito access token to the API, never the ID token', async () => {
    const session = createOidcSession(config, 'https://app.example.test');
    expect(await session.getAccessToken()).toBe('access-token-for-the-api');

    const seen: string[] = [];
    const transport = fetchTransport({
      baseUrl: config.apiBaseUrl,
      getAccessToken: session.getAccessToken,
      fetch: (_url, init) => {
        seen.push(new Headers(init?.headers).get('authorization') ?? '');
        return Promise.resolve(
          new Response(JSON.stringify({}), { headers: { 'content-type': 'application/json' } }),
        );
      },
    });
    await transport.request({
      route: 'me',
      method: 'GET',
      path: '/api/me',
      params: {},
      query: {},
      body: undefined,
      signal: new AbortController().signal,
    });
    expect(seen).toEqual(['Bearer access-token-for-the-api']);
    expect(seen.join()).not.toContain('id-token');
  });
});
