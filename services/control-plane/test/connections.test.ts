import { allRoutes } from '@bosun/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ok } from './support/api.ts';
import { createHarness, type Harness } from './support/harness.ts';

/**
 * What a connection says about its credential. `hasCredential` means that the vault holds one for it, so a source
 * the platform reaches with its own role (`aws_iam`) never has one, and is usable without waiting for consent.
 */

describe('the credential of a connection', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  }, 60_000);

  afterAll(async () => {
    await h.close();
  });

  async function connect(connector: string) {
    return allRoutes.createConnection.response.parse(
      await ok(h, 'anna', 'createConnection', {
        body: { environment: 'test', connector, displayName: connector },
      }),
    );
  }

  it('is never claimed for a source the platform reaches with its own role', async () => {
    for (const connector of ['s3-documents', 'glue-tms']) {
      const created = await connect(connector);
      expect(created.connection).toMatchObject({
        auth: 'aws_iam',
        hasCredential: false,
        status: 'connected',
      });
      expect(created.consentUrl).toBeUndefined();
    }
    const { connections } = allRoutes.listConnections.response.parse(
      await ok(h, 'dev', 'listConnections', { query: { environment: 'test' } }),
    );
    const sources = connections.filter((connection) => connection.auth === 'aws_iam');
    expect(sources.map((source) => [source.type, source.hasCredential, source.status]).sort()).toEqual([
      ['document_source', false, 'connected'],
      ['structured_source', false, 'connected'],
    ]);
    // Nothing was registered on the gateway for them, so there is no credential provider either.
    expect(h.ports.gateway.registered.filter((key) => /s3-documents|glue-tms/.test(key))).toEqual([]);
  });

  it('is claimed for a gateway target once the vault holds it, and not before', async () => {
    const pending = await connect('slack');
    expect(pending.connection).toMatchObject({
      auth: 'oauth_consent',
      hasCredential: false,
      status: 'pending',
    });
    // The admin completes consent at the provider; connecting again finds the credential in the vault.
    h.ports.gateway.consented.add('hanse/test/slack');
    const connected = await connect('slack');
    expect(connected.connection).toMatchObject({ hasCredential: true, status: 'connected' });
  });
});
