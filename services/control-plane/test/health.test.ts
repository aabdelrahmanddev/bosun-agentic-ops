import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import type { Db } from '../src/db/db.ts';
import type { Deps } from '../src/deps.ts';
import { joseVerifier } from '../src/http/auth.ts';
import { fakePorts, POOL } from './support/fakes.ts';
import { assets, createHarness } from './support/harness.ts';
import { CLIENT_ID, ISSUER, tokenKit } from './support/tokens.ts';

/** A registry that is not there: every call fails, as before the first migration or during an outage. */
const absentDb: Db = {
  tenant: () => Promise.reject(new Error('no database')),
  system: () => Promise.reject(new Error('no database')),
  ping: () => Promise.reject(new Error('no database')),
  close: () => Promise.resolve(),
};

describe('health and readiness', () => {
  it('answers /health without a database; /readyz is 503 until marked ready, then 200 with no deep check', async () => {
    const tokens = await tokenKit();
    const deps: Deps = {
      db: absentDb,
      ports: fakePorts(),
      verifier: joseVerifier({ issuer: ISSUER, clientId: CLIENT_ID, keys: tokens.keys }),
      clock: { now: () => new Date() },
      random: { bytes: (length) => new Uint8Array(length) },
      settings: {
        stage: 'dev',
        region: 'eu-central-1',
        poolAccountId: POOL,
        issuer: 'bosun-dev',
        models: {
          extract: { modelId: 'a', fallbackModelId: 'a2' },
          agent: { modelId: 'b', fallbackModelId: 'b2' },
        },
        assets,
      },
    };
    const { app, readiness } = await buildApp(deps);
    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: 'ok' });
    const notReady = await app.inject({ method: 'GET', url: '/readyz' });
    expect([notReady.statusCode, notReady.json()]).toEqual([503, { status: 'not_ready' }]);
    // `main.ts` marks it once the registry is migrated and the workers run.
    readiness.markReady();
    const ready = await app.inject({ method: 'GET', url: '/readyz' });
    expect([ready.statusCode, ready.json()]).toEqual([200, { status: 'ready' }]);
    // Ready for the life of the process: the registry being unreachable now does not take the task out of service.
    expect((await app.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(200);
    await app.close();
  });

  it('is ready once the registry is migrated, and sets security headers', async () => {
    const harness = await createHarness();
    const ready = await harness.app.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(200);
    expect(ready.headers['x-content-type-options']).toBe('nosniff');
    const unknown = await harness.app.inject({ method: 'GET', url: '/nothing-here' });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ error: { code: 'not_found' } });
    await harness.close();
  }, 60_000);
});
