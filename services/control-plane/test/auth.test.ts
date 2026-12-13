import { allRoutes } from '@bosun/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { errorCode, ok, request } from './support/api.ts';
import { createHarness, type Harness, SUBJECTS } from './support/harness.ts';
import { CLIENT_ID } from './support/tokens.ts';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
}, 60_000);

afterAll(async () => {
  await h.close();
});

async function withToken(token: string | undefined) {
  return h.app.inject({
    method: 'GET',
    url: '/api/me',
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  });
}

describe('authentication', () => {
  const carla = SUBJECTS.carla ?? '';

  it('accepts a valid access token of the web client', async () => {
    expect((await withToken(await h.tokens.token(carla))).statusCode).toBe(200);
  });

  it.each([
    ['no token', async () => undefined],
    ['a token signed by another key', () => h.tokens.token(carla, { key: 'other' })],
    [
      'another issuer',
      () => h.tokens.token(carla, { iss: 'https://cognito-idp.eu-central-1.amazonaws.com/other' }),
    ],
    ['an access token of another client', () => h.tokens.token(carla, { clientId: `${CLIENT_ID}-other` })],
    ['an ID token of the same pool and client', () => h.tokens.token(carla, { kind: 'id' })],
    ['an expired token', () => h.tokens.token(carla, { expiresIn: Math.floor(Date.now() / 1000) - 120 })],
    ['garbage', async () => 'not.a.jwt'],
  ])('refuses %s with 401', async (_label, make) => {
    const response = await withToken(await make());
    expect(response.statusCode).toBe(401);
    expect(errorCode(response)).toBe('unauthenticated');
  });

  it('refuses a verified user without a membership with 403', async () => {
    const response = await withToken(await h.tokens.token('sub-nobody'));
    expect(response.statusCode).toBe(403);
  });

  it('never echoes the token or internals in an error', async () => {
    const token = await h.tokens.token(carla, { key: 'other' });
    const response = await withToken(token);
    expect(response.body).not.toContain(token);
    expect(response.body).not.toMatch(/stack|JWS|JOSE/i);
  });
});

describe('authorization', () => {
  it('refuses a member without the route role with 403', async () => {
    // Dev is a junior operator: not an owner or admin.
    const response = await request(h, 'dev', 'createConnection', {
      body: { environment: 'test', connector: 'slack', displayName: 'Slack' },
    });
    expect(response.statusCode).toBe(403);
    expect(errorCode(response)).toBe('forbidden');
    expect(
      (await request(h, 'dev', 'setEnforcementMode', { body: { environment: 'test', mode: 'LOG_ONLY' } }))
        .statusCode,
    ).toBe(403);
    expect((await request(h, 'carla', 'draftWorkflow', { body: { description: 'x' } })).statusCode).toBe(403);
  });

  it('takes the tenant from the membership, never from the body or a header', async () => {
    const created = allRoutes.createConnection.response.parse(
      await ok(h, 'anna', 'createConnection', {
        body: { environment: 'test', connector: 'slack', displayName: 'Slack', tenantId: 'northwind' },
        headers: { 'x-tenant-id': 'northwind' },
      }),
    );
    expect(created.connection.tenantId).toBe('hanse');
    const northwind = allRoutes.listConnections.response.parse(
      await ok(h, 'nora', 'listConnections', { query: { environment: 'test' } }),
    );
    expect(northwind.connections.some((connection) => connection.target === 'slack')).toBe(false);
  });
});

describe('rate limiting and headers', () => {
  it('sets security headers on API answers', async () => {
    const response = await request(h, 'carla', 'me');
    expect(response.headers['strict-transport-security']).toBeDefined();
    expect(response.headers['content-security-policy']).toContain("default-src 'none'");
    expect(response.headers['x-request-id']).toBeDefined();
  });
});
