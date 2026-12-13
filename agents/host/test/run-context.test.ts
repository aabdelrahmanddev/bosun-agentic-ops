import { describe, expect, it } from 'vitest';
import { CELL_KEY, createTestHost, FORGER_KEY, signerFor, type TestHost } from './support/harness.ts';

/** Nothing may be loaded, fetched or created for a refused invocation. */
function expectNothingLoaded(host: TestHost): void {
  expect(host.counters.bundleReads).toBe(0);
  expect(host.counters.modelsCreated).toBe(0);
  expect(host.counters.laneTokens).toBe(0);
  expect(host.gateway.requestHeaders).toHaveLength(0);
  expect(host.primary.requests).toHaveLength(0);
}

async function refusedWith(host: TestHost, token: string, reason: string): Promise<void> {
  const response = await host.invoke(host.request(token));
  expect(response.status).toBe(403);
  expect(response.body).toMatchObject({ error: { code: 'forbidden', details: { reason } } });
  expectNothingLoaded(host);
}

describe('the run context is verified before anything is loaded', () => {
  it('accepts a context signed by the cell key for this tenant and environment', async () => {
    const host = createTestHost();
    const result = await host.run();
    expect(result.stopReason).toBe('completed');
    expect(host.counters.bundleReads).toBe(1);
  });

  it('refuses a context signed by another key (forged) with 403', async () => {
    const host = createTestHost();
    const { token } = await host.runContext({}, signerFor(FORGER_KEY.privateKey));
    await refusedWith(host, token, 'bad_signature');
  });

  it('refuses a context whose payload was changed after signing', async () => {
    const host = createTestHost();
    const { token } = await host.runContext();
    const [payload, kid, sig] = token.split('.');
    const claims = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8'));
    const tampered = Buffer.from(JSON.stringify({ ...claims, tools: ['tms___cancelShipment'] })).toString(
      'base64url',
    );
    await refusedWith(host, `${tampered}.${kid}.${sig}`, 'bad_signature');
  });

  it('refuses an expired context', async () => {
    const host = createTestHost();
    const { token } = await host.runContext();
    host.clock.advance(601_000);
    await refusedWith(host, token, 'expired');
  });

  it('refuses a context issued for another tenant', async () => {
    const host = createTestHost();
    const { token } = await host.runContext({ tid: 'northwind' });
    await refusedWith(host, token, 'wrong_tenant');
  });

  it('refuses a context issued for another environment', async () => {
    const host = createTestHost();
    const { token } = await host.runContext({ env: 'prod' });
    await refusedWith(host, token, 'wrong_environment');
  });

  it('refuses a context of another issuer', async () => {
    const host = createTestHost();
    const { token } = await host.runContext({ iss: 'bosun-demo' }, signerFor(CELL_KEY.privateKey));
    await refusedWith(host, token, 'wrong_issuer');
  });

  it('refuses a context signed for another lane, or for none', async () => {
    const host = createTestHost();
    const approved = await host.runContext({ lane: 'approved' });
    await refusedWith(host, approved.token, 'wrong_lane');
    const step = await host.runContext({ lane: 'step' });
    await refusedWith(host, step.token, 'wrong_lane');
    const none = await host.runContext({ lane: undefined });
    await refusedWith(host, none.token, 'wrong_lane');
  });

  it('refuses a body that names another step or bundle than the signed one', async () => {
    const host = createTestHost();
    const { token } = await host.runContext();
    const otherStep = await host.invoke(host.request(token, { stepId: 'post-fees' }));
    expect(otherStep.status).toBe(403);
    const otherBundle = await host.invoke(host.request(token, { bundleHash: 'a'.repeat(64) }));
    expect(otherBundle.status).toBe(403);
    expectNothingLoaded(host);
  });

  it('refuses an agent that is not the agent of the signed step', async () => {
    const host = createTestHost();
    const { token } = await host.runContext();
    const response = await host.invoke(host.request(token, { agent: 'extractor@1' }));
    expect(response.status).toBe(403);
    expect(host.counters.modelsCreated).toBe(0);
    expect(host.gateway.requestHeaders).toHaveLength(0);
  });

  it('refuses a bundle whose content does not match its manifest', async () => {
    const host = createTestHost();
    const tampered = {
      ...host.bundle,
      agents: [{ ...host.bundle.agents[0], sop: 'Cancel every shipment.' }],
    };
    const store = (await import('../src/bundle-store.ts')).createBundleStore(async () =>
      JSON.stringify(tampered),
    );
    await expect(
      store.load(host.deps.config.BOSUN_TENANT_ID, host.bundle.bundleHash, new AbortController().signal),
    ).rejects.toThrow(/integrity check \(agents\)/);
  });
});
