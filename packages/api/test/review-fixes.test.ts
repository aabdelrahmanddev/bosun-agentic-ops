import { beforeAll, describe, expect, it } from 'vitest';
import { PlatformError } from '@platform/core';
import { buildServer, signWebhook } from '../src/http/server';
import { AwsSecretsManagerStore } from '../src/services/infra';
import { setup, type Ctx } from './helpers';

/** Regression tests for the security/reliability review fixes (2026-12). Cross-tenant cases also live here. */
describe('review fixes', () => {
  let c: Ctx;
  beforeAll(async () => {
    c = await setup();
  });

  describe('member management cannot escalate or lock out', () => {
    let adminToken: string;
    beforeAll(async () => {
      const inv = await c.as('hanse', 'anna', 'POST', '/api/members/invite', { email: 'admin-rf@hanse.example', role: 'org_admin' });
      const acc = await c.app.inject({ method: 'POST', url: '/api/invitations/accept', payload: { token: inv.body.token, displayName: 'Admin RF' } });
      adminToken = acc.json().token;
    });

    it('an admin cannot demote or suspend the owner, nor promote anyone to a role above their own', async () => {
      const owner = c.seed.hanse.users.anna;
      expect((await c.api(adminToken, 'PATCH', `/api/members/${owner}`, { role: 'viewer' })).status).toBe(403);
      expect((await c.api(adminToken, 'PATCH', `/api/members/${owner}`, { status: 'suspended' })).status).toBe(403);
      expect((await c.api(adminToken, 'PATCH', `/api/members/${c.seed.hanse.users.vic}`, { role: 'org_owner' })).status).toBe(403);
      expect((await c.api(adminToken, 'PATCH', `/api/members/${c.seed.hanse.users.vic}`, { role: 'operator' })).status).toBe(200);
      expect((await c.principal('hanse', 'anna')).orgRole).toBe('org_owner');
    });

    it('nobody edits their own membership (no self-promotion, no self-lockout)', async () => {
      expect((await c.as('hanse', 'anna', 'PATCH', `/api/members/${c.seed.hanse.users.anna}`, { role: 'viewer' })).status).toBe(403);
      const me = (await c.api(adminToken, 'GET', '/api/me')).body;
      expect((await c.api(adminToken, 'PATCH', `/api/members/${me.principal.userId}`, { role: 'org_owner' })).status).toBe(403);
    });
  });

  describe('client-supplied workspace ids must be visible to the tenant (FKs bypass RLS)', () => {
    const foreign = () => c.seed.northwind.workspaces.support;

    it('knowledge, connections and workspace roles refuse another tenant\'s workspace id', async () => {
      expect((await c.as('hanse', 'anna', 'POST', '/api/knowledge', { title: 'x-tenant', body: 'b', workspaceId: foreign() })).status).toBe(404);
      expect((await c.as('hanse', 'anna', 'POST', '/api/connections', { connectorId: 'email', name: 'xtenant', credential: { apiKey: 'k' }, workspaceId: foreign() })).status).toBe(404);
      expect((await c.as('hanse', 'anna', 'POST', `/api/workspaces/${foreign()}/members`, { userId: c.seed.hanse.users.vic, role: 'operator' })).status).toBe(404);
      // and nothing was written on the other side
      const nw = await c.p.db.tenant(c.seed.northwind.tenantId, (q) => q.q(`select 1 from knowledge_docs where title = 'x-tenant'`));
      expect(nw).toHaveLength(0);
    });

    it('a user of another tenant cannot be given a workspace role', async () => {
      const r = await c.as('hanse', 'anna', 'POST', `/api/workspaces/${c.seed.hanse.workspaces.ocean}/members`, { userId: c.seed.northwind.users.olivia, role: 'operator' });
      expect(r.status).toBe(404);
    });
  });

  describe('webhooks', () => {
    it('rejects a duplicate delivery (same signature) as a replay', async () => {
      const payload = { filename: 'replay.txt', text: 'MANIFEST' };
      const first = await c.hook(c.seed.hanse.endpoints.manifest, payload);
      expect(first.status).toBe(202);
      const again = await c.hook(c.seed.hanse.endpoints.manifest, payload);
      expect(again.status).toBe(409);
    });

    it('rejects a signed non-JSON body', async () => {
      const ep = c.seed.hanse.endpoints.manifest;
      const raw = 'filename=x';
      const ts = Math.floor(c.clock.now().getTime() / 1000);
      const res = await c.app.inject({
        method: 'POST',
        url: new URL(ep.url).pathname,
        payload: raw,
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-timestamp': String(ts), 'x-signature': signWebhook(ep.signingSecret, ts, raw) },
      });
      expect([400, 415]).toContain(res.statusCode);
    });
  });

  describe('health and errors', () => {
    it('/healthz is shallow and /readyz checks the database', async () => {
      const h = await c.app.inject({ method: 'GET', url: '/healthz' });
      expect(h.statusCode).toBe(200);
      expect(h.json()).toEqual({ ok: true });
      expect((await c.app.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(200);
    });

    it('unexpected errors return a generic message, not internals', async () => {
      const app = await buildServer(c.p);
      app.get('/api/__boom', async () => {
        throw new Error('connection to db-internal.cluster-xyz:5432 failed with password=hunter2');
      });
      const res = await app.inject({ method: 'GET', url: '/api/__boom' });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toMatchObject({ error: { code: 'INTERNAL', message: 'internal error' } });
      expect(res.body).not.toContain('hunter2');
      await app.close();
    });
  });

  describe('AWS secret store ownership check', () => {
    const tenant = '11111111-1111-1111-1111-111111111111';
    const store = new AwsSecretsManagerStore('platform', undefined, { send: async () => ({ SecretString: '{"k":"v"}' }) } as never);
    const arn = (name: string) => `aws:arn:aws:secretsmanager:eu-central-1:123456789012:secret:${name}-AbCdEf`;

    it('accepts only secrets under this store prefix and this tenant path', async () => {
      await expect(store.get(tenant, arn(`platform/tenants/${tenant}/conn/x`))).resolves.toEqual({ k: 'v' });
      for (const name of [`other/tenants/${tenant}/conn/x`, `platform/tenants/22222222-2222-2222-2222-222222222222/conn/${tenant}/`, `x/platform/tenants/${tenant}/y`]) {
        await expect(store.get(tenant, arn(name))).rejects.toBeInstanceOf(PlatformError);
      }
    });
  });
});
