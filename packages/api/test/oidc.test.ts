import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/http/server';
import { createPlatform, type Platform } from '../src/platform';
import { seedDemo, type DemoSeed } from '../src/seed/demo';

/**
 * AUTH_MODE=oidc against a local JWKS endpoint standing in for Amazon Cognito: the API verifies signature, issuer,
 * audience, token_use and email_verified, maps the email to a platform user, and selects the organization with
 * x-tenant-id (membership re-checked on every request).
 */
describe('OIDC authentication', () => {
  let jwks: Server;
  let issuer: string;
  let privateKey: CryptoKey;
  let p: Platform;
  let app: FastifyInstance;
  let seed: DemoSeed;
  const audience = 'spa-client-123';

  beforeAll(async () => {
    const kp = await generateKeyPair('RS256');
    privateKey = kp.privateKey as CryptoKey;
    const jwk = { ...(await exportJWK(kp.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    jwks = createServer((req, res) => {
      if (req.url === '/.well-known/jwks.json') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ keys: [jwk] }));
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((r) => jwks.listen(0, '127.0.0.1', r));
    issuer = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}`;
    p = await createPlatform({
      env: {
        AUTH_MODE: 'oidc',
        OIDC_ISSUER: issuer,
        OIDC_AUDIENCE: audience,
        OIDC_AUTHORIZE_URL: `${issuer}/oauth2/authorize`,
        OIDC_TOKEN_URL: `${issuer}/oauth2/token`,
        JWT_SECRET: 'oidc-test-secret-0123456789abcdef0123',
        MODEL_PROVIDER: 'demo',
      },
    });
    seed = await seedDemo(p);
    app = await buildServer(p);
  });

  afterAll(async () => {
    await app.close();
    await p.close();
    await new Promise((r) => jwks.close(r));
  });

  const idToken = (claims: Record<string, unknown>, opts: { aud?: string; iss?: string } = {}) =>
    new SignJWT({ token_use: 'id', email_verified: true, ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(opts.iss ?? issuer)
      .setAudience(opts.aud ?? audience)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);

  const me = (token: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url: '/api/me', headers: { authorization: `Bearer ${token}`, ...headers } });

  it('exposes only public PKCE parameters and disables dev login', async () => {
    const meta = (await app.inject({ method: 'GET', url: '/api/meta' })).json();
    expect(meta.authMode).toBe('oidc');
    expect(meta.oidc).toEqual({ authorizeUrl: `${issuer}/oauth2/authorize`, tokenUrl: `${issuer}/oauth2/token`, clientId: audience, scopes: 'openid email profile' });
    expect((await app.inject({ method: 'POST', url: '/api/auth/dev-login', payload: { email: 'anna@hanse.example' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/auth/dev-users' })).statusCode).toBe(403);
  });

  it('accepts a valid ID token and maps the email to the platform user', async () => {
    const res = await me(await idToken({ email: 'Anna@Hanse.example' }));
    expect(res.statusCode).toBe(200);
    expect(res.json().principal.email).toBe('anna@hanse.example');
    expect(res.json().tenant.id).toBe(seed.hanse.tenantId);
  });

  it('rejects wrong audience, wrong issuer, unverified email, access tokens, unknown users and platform-signed tokens', async () => {
    expect((await me(await idToken({ email: 'anna@hanse.example' }, { aud: 'other-client' }))).statusCode).toBe(401);
    expect((await me(await idToken({ email: 'anna@hanse.example' }, { iss: 'https://evil.example' }))).statusCode).toBe(401);
    expect((await me(await idToken({ email: 'anna@hanse.example', email_verified: false }))).statusCode).toBe(401);
    expect((await me(await idToken({ email: 'anna@hanse.example', token_use: 'access' }))).statusCode).toBe(401);
    expect((await me(await idToken({ email: 'nobody@nowhere.example' }))).statusCode).toBe(403);
    const hs = await p.auth.issue(seed.hanse.users.anna, seed.hanse.tenantId);
    expect((await me(hs)).statusCode).toBe(401);
  });

  it('selects the organization with x-tenant-id and re-checks membership', async () => {
    const mia = await idToken({ email: 'mia@consulting.example' });
    const first = await me(mia);
    expect(first.statusCode).toBe(200);
    expect(first.json().organizations).toHaveLength(2);
    const nw = await me(mia, { 'x-tenant-id': seed.northwind.tenantId });
    expect(nw.json().tenant.id).toBe(seed.northwind.tenantId);
    const switched = await app.inject({ method: 'POST', url: '/api/auth/switch-tenant', headers: { authorization: `Bearer ${mia}` }, payload: { tenantId: seed.hanse.tenantId } });
    expect(switched.json()).toEqual({ token: null, tenantId: seed.hanse.tenantId });
    const anna = await idToken({ email: 'anna@hanse.example' });
    const spoof = await me(anna, { 'x-tenant-id': seed.northwind.tenantId });
    expect([403, 404]).toContain(spoof.statusCode);
  });
});
