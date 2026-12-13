import {
  allRoutes,
  TenantIdSchema,
  TriggerAcceptedSchema,
  WEBHOOK,
  webhookSecretName,
} from '@bosun/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { signatureMatches, signWebhook } from '../src/modules/runs/webhook.ts';
import { errorCode, ok } from './support/api.ts';
import { createHarness, type Harness } from './support/harness.ts';
import { liveInTest, WORKFLOW } from './support/scenario.ts';

let h: Harness;
let hookPath = '';
let hookId = '';
let secret = '';
let sample: Record<string, unknown> = {};

beforeAll(async () => {
  h = await createHarness();
  sample = (await liveInTest(h)).sample;
  const created = allRoutes.createWorkflowHook.response.parse(
    await ok(h, 'ben', 'createWorkflowHook', { params: { name: WORKFLOW }, body: { environment: 'test' } }),
  );
  hookPath = created.hook.path;
  hookId = created.hook.hookId;
  secret = created.secret;
}, 120_000);

afterAll(async () => {
  await h.close();
});

// A new second for every test, so that no two tests send the same signature by accident.
beforeEach(() => {
  h.clock.advance(2_000);
});

function deliver(
  body: string,
  options: { timestamp?: number; signature?: string; delivery?: string; path?: string } = {},
) {
  const timestamp = String(options.timestamp ?? Math.floor(h.clock.now().getTime() / 1000));
  return h.app.inject({
    method: 'POST',
    url: options.path ?? hookPath,
    payload: body,
    headers: {
      'content-type': 'application/json',
      [WEBHOOK.headers.timestamp]: timestamp,
      [WEBHOOK.headers.signature]:
        options.signature ?? `${WEBHOOK.signaturePrefix}${signWebhook(secret, timestamp, body)}`,
      ...(options.delivery === undefined ? {} : { [WEBHOOK.headers.delivery]: options.delivery }),
    },
  });
}

describe('the signed webhook', () => {
  it('starts a run for a correctly signed delivery, in the tenant of the hook', async () => {
    const started = h.ports.executions.started.length;
    const response = await deliver(JSON.stringify(sample), { delivery: 'delivery-0001' });
    expect(response.statusCode).toBe(202);
    const { runId } = TriggerAcceptedSchema.parse(response.json());
    expect(h.ports.executions.started).toHaveLength(started + 1);
    expect(h.ports.executions.started.at(-1)).toMatchObject({
      runId,
      tenantId: 'hanse',
      environment: 'test',
    });
    const run = allRoutes.getRun.response.parse(await ok(h, 'dev', 'getRun', { params: { runId } }));
    expect(run.run.workflow).toBe(`${WORKFLOW}@1`);
  });

  it('answers a replayed delivery id with the first run and starts nothing', async () => {
    const body = JSON.stringify(sample);
    const first = TriggerAcceptedSchema.parse((await deliver(body, { delivery: 'delivery-0002' })).json());
    const started = h.ports.executions.started.length;
    h.clock.advance(5_000);
    const replay = await deliver(body, { delivery: 'delivery-0002' });
    expect(replay.statusCode).toBe(202);
    expect(TriggerAcceptedSchema.parse(replay.json()).runId).toBe(first.runId);
    expect(h.ports.executions.started).toHaveLength(started);
  });

  it('answers a replayed signature without a delivery id with the first run', async () => {
    const body = JSON.stringify(sample);
    const timestamp = Math.floor(h.clock.now().getTime() / 1000);
    const first = TriggerAcceptedSchema.parse((await deliver(body, { timestamp })).json());
    const started = h.ports.executions.started.length;
    const replay = await deliver(body, { timestamp });
    expect(TriggerAcceptedSchema.parse(replay.json()).runId).toBe(first.runId);
    expect(h.ports.executions.started).toHaveLength(started);
  });

  it('refuses a bad signature', async () => {
    const response = await deliver(JSON.stringify(sample), {
      signature: `${WEBHOOK.signaturePrefix}${'0'.repeat(64)}`,
    });
    expect(response.statusCode).toBe(401);
    expect(errorCode(response)).toBe('unauthenticated');
  });

  it('refuses a body changed after signing', async () => {
    const timestamp = Math.floor(h.clock.now().getTime() / 1000);
    const signature = `${WEBHOOK.signaturePrefix}${signWebhook(secret, String(timestamp), JSON.stringify(sample))}`;
    const response = await deliver(JSON.stringify({ ...sample, extra: 1 }), { timestamp, signature });
    expect(response.statusCode).toBe(401);
  });

  it('refuses a stale timestamp, even correctly signed', async () => {
    const stale = Math.floor(h.clock.now().getTime() / 1000) - WEBHOOK.toleranceSeconds - 1;
    const response = await deliver(JSON.stringify(sample), { timestamp: stale });
    expect(response.statusCode).toBe(401);
  });

  it('answers 404 for an unknown hook and 400 for a payload outside the trigger schema', async () => {
    expect((await deliver('{}', { path: '/hooks/hk_01J0000000000000000000000Z' })).statusCode).toBe(404);
    const response = await deliver(JSON.stringify({ unexpected: true }));
    expect(response.statusCode).toBe(400);
    expect(errorCode(response)).toBe('validation');
  });

  it('compares signatures in constant time, and only well-formed ones', () => {
    const good = signWebhook('s', '1', 'b');
    expect(signatureMatches(good, good)).toBe(true);
    expect(signatureMatches(good, good.slice(0, 10))).toBe(false);
    expect(signatureMatches(good, good.toUpperCase())).toBe(false);
    expect(signatureMatches(good, signWebhook('other', '1', 'b'))).toBe(false);
  });
});

describe('signing secrets in Secrets Manager (D-028)', () => {
  const hanse = TenantIdSchema.parse('hanse');

  it('keeps the secret only in Secrets Manager, tagged for destroy, and only its name in the registry', async () => {
    const name = webhookSecretName('dev', hanse, hookId);
    const stored = h.ports.webhookSecrets.secrets.get(name);
    expect(stored?.value).toBe(secret);
    expect(stored?.tags).toEqual({ project: 'workflow-os', env: 'dev', 'bosun:tenant': 'hanse' });
    const row = await h.db.tenant(hanse, (sql) =>
      sql.one(z.record(z.string(), z.unknown()), 'SELECT * FROM webhooks WHERE hook_id = $1', [hookId]),
    );
    expect(row.secret_name).toBe(name);
    expect(Object.keys(row)).not.toContain('secret');
    // No column of any webhook row, nor the audit entry of its creation, holds the secret.
    const everything = await h.db.tenant(hanse, async (sql) => ({
      hooks: await sql.many(z.unknown(), 'SELECT * FROM webhooks'),
      audit: await sql.many(z.unknown(), `SELECT * FROM audit_log WHERE action = 'workflow.hook.created'`),
    }));
    expect(JSON.stringify(everything)).not.toContain(secret);
  });

  it('verifies a delivery against the secret read from Secrets Manager', async () => {
    const reads = h.ports.webhookSecrets.reads;
    const response = await deliver(JSON.stringify(sample), { delivery: 'delivery-secrets-1' });
    expect(response.statusCode).toBe(202);
    expect(h.ports.webhookSecrets.reads).toBe(reads + 1);
  });

  it('refuses a body changed after signing', async () => {
    const timestamp = Math.floor(h.clock.now().getTime() / 1000);
    const signature = `${WEBHOOK.signaturePrefix}${signWebhook(secret, String(timestamp), JSON.stringify(sample))}`;
    const response = await deliver(`${JSON.stringify(sample)} `, { timestamp, signature });
    expect(response.statusCode).toBe(401);
    expect(errorCode(response)).toBe('unauthenticated');
  });

  it('fails closed when the registry names another secret than the tenant and hook give', async () => {
    const name = webhookSecretName('dev', hanse, hookId);
    await h.db.tenant(hanse, (sql) =>
      sql.exec('UPDATE webhooks SET secret_name = $2 WHERE hook_id = $1', [
        hookId,
        webhookSecretName('dev', TenantIdSchema.parse('northwind'), hookId),
      ]),
    );
    try {
      const response = await deliver(JSON.stringify(sample), { delivery: 'delivery-secrets-2' });
      expect(response.statusCode).not.toBe(202);
      expect(errorCode(response)).toBe('isolation_violation');
    } finally {
      await h.db.tenant(hanse, (sql) =>
        sql.exec('UPDATE webhooks SET secret_name = $2 WHERE hook_id = $1', [hookId, name]),
      );
    }
  });

  it('fails closed when the secret is missing, and starts nothing', async () => {
    const created = allRoutes.createWorkflowHook.response.parse(
      await ok(h, 'ben', 'createWorkflowHook', { params: { name: WORKFLOW }, body: { environment: 'test' } }),
    );
    h.ports.webhookSecrets.delete(webhookSecretName('dev', hanse, created.hook.hookId));
    const started = h.ports.executions.started.length;
    const timestamp = String(Math.floor(h.clock.now().getTime() / 1000));
    const body = JSON.stringify(sample);
    const response = await h.app.inject({
      method: 'POST',
      url: created.hook.path,
      payload: body,
      headers: {
        'content-type': 'application/json',
        [WEBHOOK.headers.timestamp]: timestamp,
        [WEBHOOK.headers.signature]:
          `${WEBHOOK.signaturePrefix}${signWebhook(created.secret, timestamp, body)}`,
      },
    });
    expect(response.statusCode).toBe(500);
    expect(errorCode(response)).toBe('internal');
    expect(h.ports.executions.started).toHaveLength(started);
  });
});
