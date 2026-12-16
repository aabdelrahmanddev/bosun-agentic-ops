import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { authenticate } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import type { Db } from '../src/db.ts';
import { createHandler } from '../src/handler.ts';
import { createLogger } from '../src/logger.ts';
import { ShipmentSchema } from '../src/schemas.ts';
import type { Harness } from './helpers.ts';
import { createHarness, DEMO_SHIPMENT, hanse } from './helpers.ts';

let tms: Harness;
beforeAll(async () => {
  tms = await createHarness();
});
beforeEach(() => tms.fresh());
afterAll(() => tms.close());

const LogLineSchema = z.object({
  level: z.string(),
  time: z.string(),
  service: z.literal('sandbox-tms'),
  message: z.string(),
  requestId: z.string(),
  method: z.string(),
  route: z.string().nullable(),
  operationId: z.string().nullable(),
  status: z.number(),
  durationMs: z.number(),
  dataset: z.string().nullable(),
  actor: z.string().nullable(),
  errorCode: z.string().nullable(),
  faultFired: z.boolean(),
  errorName: z.string().optional(),
  errorMessage: z.string().optional(),
});

const lastLog = () => LogLineSchema.parse(JSON.parse(tms.logLines.at(-1) ?? '{}'));

describe('request logging', () => {
  it('writes one JSON line per request, with the request id and the outcome', async () => {
    await tms.call('GET', `/shipments/${DEMO_SHIPMENT}`, { claims: hanse });
    await tms.call('GET', '/shipments/HF-SEA-99999', { claims: hanse });

    expect(tms.logLines).toHaveLength(2);
    expect(LogLineSchema.parse(JSON.parse(tms.logLines[0] ?? '{}'))).toMatchObject({
      level: 'info',
      message: 'request',
      method: 'GET',
      route: 'GET /shipments/{reference}',
      operationId: 'getShipment',
      status: 200,
      dataset: 'hanse',
      actor: 'hanse-gateway',
      errorCode: null,
      faultFired: false,
    });
    expect(lastLog()).toMatchObject({ status: 404, errorCode: 'SHIPMENT_NOT_FOUND' });
    expect(lastLog().requestId).toMatch(/^req-\d+$/);
  });

  it('never logs a request or response body, nor the path with its identifiers', async () => {
    const secretSummary = 'CONFIDENTIAL-SUMMARY-9f3a';
    const secretEvidence = 'CONFIDENTIAL-EVIDENCE-71bc';
    const created = await tms.call('POST', '/exceptions', {
      claims: hanse,
      body: {
        reference: DEMO_SHIPMENT,
        kind: 'OTHER',
        summary: secretSummary,
        evidence: [secretEvidence],
        clientRef: 'log-test:1',
      },
    });
    expect(created.status).toBe(201);
    // A validation failure and a read as well: three different code paths, one rule.
    await tms.call('POST', '/exceptions', { claims: hanse, body: { summary: secretSummary } });
    await tms.call('GET', `/shipments/${DEMO_SHIPMENT}`, { claims: hanse });

    const logged = tms.logLines.join('\n');
    for (const text of [
      secretSummary,
      secretEvidence,
      'log-test:1',
      DEMO_SHIPMENT,
      'Baltic Timber',
      'BXFU',
    ]) {
      expect(logged).not.toContain(text);
    }
  });

  it('logs an unexpected failure as an error with its name, and tells the client nothing', async () => {
    const lines: string[] = [];
    const broken: Db = {
      query: () => Promise.reject(new Error('connection refused\n  Detail: row (secret-value)')),
      transaction: () => Promise.reject(new Error('connection refused')),
    };
    const handler = createHandler({
      db: broken,
      newId: (prefix) => `${prefix}_x`,
      seedFor: () => undefined,
      sleep: () => Promise.resolve(),
      log: createLogger((line) => {
        lines.push(line);
      }),
    });
    const result = await handler({
      rawPath: `/shipments/${DEMO_SHIPMENT}`,
      requestContext: { requestId: 'req-x', http: { method: 'GET' }, authorizer: { jwt: { claims: hanse } } },
    });

    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body ?? '{}')).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'The request could not be completed.',
    });
    const line = LogLineSchema.parse(JSON.parse(lines[0] ?? '{}'));
    expect(line).toMatchObject({
      level: 'error',
      status: 500,
      errorName: 'Error',
      errorMessage: 'connection refused',
    });
    expect(lines[0]).not.toContain('secret-value');
  });
});

describe('the API Gateway event', () => {
  const event = (overrides: Record<string, unknown>) => ({
    rawPath: `/shipments/${DEMO_SHIPMENT}`,
    requestContext: { requestId: 'req-e', http: { method: 'GET' }, authorizer: { jwt: { claims: hanse } } },
    ...overrides,
  });

  async function invoke(input: unknown) {
    const handler = createHandler({
      db: tms.db,
      newId: (prefix) => `${prefix}_evt`,
      seedFor: () => undefined,
      sleep: () => Promise.resolve(),
      log: createLogger(() => undefined),
    });
    const result = await handler(input);
    const body: unknown = JSON.parse(result.body ?? 'null');
    return { status: result.statusCode, headers: result.headers, body };
  }

  it('answers JSON that must not be cached', async () => {
    const { status, headers } = await invoke(event({}));
    expect(status).toBe(200);
    expect(headers).toEqual({ 'content-type': 'application/json', 'cache-control': 'no-store' });
  });

  it('serves a named stage, whose name prefixes the path', async () => {
    const { status, body } = await invoke(
      event({
        rawPath: `/dev/shipments/${DEMO_SHIPMENT}`,
        requestContext: {
          requestId: 'req-s',
          stage: 'dev',
          http: { method: 'GET' },
          authorizer: { jwt: { claims: hanse } },
        },
      }),
    );
    expect(status).toBe(200);
    expect(ShipmentSchema.parse(body).reference).toBe(DEMO_SHIPMENT);
  });

  it('decodes a base64 body', async () => {
    const json = JSON.stringify({ reason: 'sent as base64' });
    const { status } = await invoke(
      event({
        rawPath: '/shipments/HF-SEA-10021/cancel',
        body: Buffer.from(json, 'utf8').toString('base64'),
        isBase64Encoded: true,
        requestContext: {
          requestId: 'req-b',
          http: { method: 'POST' },
          authorizer: { jwt: { claims: hanse } },
        },
      }),
    );
    expect(status).toBe(200);
  });

  it('rejects a body that is not JSON and one that is too large', async () => {
    const post = { requestId: 'req-j', http: { method: 'POST' }, authorizer: { jwt: { claims: hanse } } };
    const notJson = await invoke(event({ rawPath: '/exceptions', body: '{not json', requestContext: post }));
    expect(notJson.status).toBe(400);
    expect(notJson.body).toMatchObject({ code: 'INVALID_JSON' });

    const huge = JSON.stringify({ summary: 'x'.repeat(70_000) });
    const tooLarge = await invoke(event({ rawPath: '/exceptions', body: huge, requestContext: post }));
    expect(tooLarge.status).toBe(413);
  });

  it('answers 500 for an event that is not an HTTP API event, without touching the database', async () => {
    const { status } = await invoke({ Records: [] });
    expect(status).toBe(500);
  });
});

describe('claims', () => {
  it('reads scopes from a space-separated string, a bracketed list or an array', () => {
    for (const scope of [
      'tms/access tms/dataset.hanse',
      '[tms/access tms/dataset.hanse]',
      ['tms/access', 'tms/dataset.hanse'],
    ]) {
      const principal = authenticate({ client_id: 'c1', scope });
      expect([...principal.scopes].sort()).toEqual(['tms/access', 'tms/dataset.hanse']);
      expect(principal.dataset).toBe('hanse');
    }
  });

  it('takes the actor from client_id, then azp, then sub, and refuses a token with none', () => {
    const scope = 'tms/dataset.hanse';
    expect(authenticate({ client_id: 'a', azp: 'b', sub: 'c', scope }).actor).toBe('a');
    expect(authenticate({ azp: 'b', sub: 'c', scope }).actor).toBe('b');
    expect(authenticate({ sub: 'c', scope }).actor).toBe('c');
    expect(() => authenticate({ scope })).toThrow(/does not identify a client/);
  });

  it('accepts a dataset scope only in its exact form', () => {
    for (const scope of [
      'tms/dataset.',
      'tms/dataset.Hanse',
      'tms/dataset.hanse/x',
      'xtms/dataset.hanse',
      'dataset.hanse',
    ]) {
      expect(() => authenticate({ client_id: 'c', scope: `tms/access ${scope}` })).toThrow(
        /exactly one dataset scope/,
      );
    }
  });
});

describe('configuration', () => {
  const env = {
    TMS_DB_CLUSTER_ARN: 'arn:aws:rds:us-east-1:111122223333:cluster:sandbox-tms',
    TMS_DB_SECRET_ARN: 'arn:aws:secretsmanager:us-east-1:111122223333:secret:sandbox-tms-db-AbCdEf',
    TMS_DB_NAME: 'tms',
  };

  it('parses the three variables and takes the Region from the cluster ARN', () => {
    expect(loadConfig(env)).toEqual({
      clusterArn: env.TMS_DB_CLUSTER_ARN,
      secretArn: env.TMS_DB_SECRET_ARN,
      database: 'tms',
      region: 'us-east-1',
    });
  });

  it('names every variable that is missing or malformed', () => {
    expect(() => loadConfig({})).toThrow(/TMS_DB_CLUSTER_ARN.*TMS_DB_SECRET_ARN.*TMS_DB_NAME/);
    expect(() => loadConfig({ ...env, TMS_DB_CLUSTER_ARN: 'sandbox-tms' })).toThrow(/Aurora cluster ARN/);
    expect(() => loadConfig({ ...env, TMS_DB_NAME: 'tms; DROP' })).toThrow(/database name/);
  });
});
