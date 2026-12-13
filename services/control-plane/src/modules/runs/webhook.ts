import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  EnvironmentSchema,
  JsonObjectSchema,
  PlatformError,
  type RunId,
  RunIdSchema,
  type TenantId,
  TenantIdSchema,
  TriggerAcceptedSchema,
  WEBHOOK,
  webhookSecretName,
} from '@bosun/contracts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { isoColumnOrNull, type Sql } from '../../db/db.ts';
import type { Deps } from '../../deps.ts';
import type { RunsService } from './service.ts';

const HookRow = z.object({
  tenant_id: TenantIdSchema,
  workflow: z.string(),
  environment: EnvironmentSchema,
  secret_name: z.string().nullable(),
  revoked_at: isoColumnOrNull,
});

function header(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function unauthenticated(message: string): PlatformError {
  return new PlatformError('unauthenticated', message);
}

/** Constant-time comparison of two hex signatures of the same length. */
export function signatureMatches(expectedHex: string, givenHex: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(givenHex)) return false;
  return timingSafeEqual(Buffer.from(expectedHex, 'hex'), Buffer.from(givenHex, 'hex'));
}

export function signWebhook(secret: string, timestamp: string, body: Buffer | string): string {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex');
}

/**
 * `POST /hooks/:hookId`: the signed trigger of one workflow in one environment. The tenant comes from the hook
 * id, never from the body. The HMAC covers the timestamp and the raw bytes as received, so the body is read as
 * a buffer in this plugin only. A repeated delivery id or a repeated signature answers with the first run.
 *
 * The key is the hook's secret in Secrets Manager (D-028). Every way of not having it refuses the delivery: no
 * name in the registry, a name that is not the one the tenant and hook id give, or no secret under that name.
 */
export function registerWebhook(app: FastifyInstance, deps: Deps, runs: RunsService): void {
  void app.register(async (hooks) => {
    hooks.removeAllContentTypeParsers();
    hooks.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 1_048_576 }, (_request, body, done) =>
      done(null, body),
    );
    hooks.post(WEBHOOK.path, async (request, reply) => {
      const { hookId } = z
        .object({ hookId: z.string().regex(/^hk_[0-9A-HJKMNP-TV-Z]{26}$/) })
        .parse(request.params);
      const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      // System access: the hook id is all a sender has; it tells which tenant the delivery is for.
      const hook = await deps.db.system((sql) =>
        sql.maybe(
          HookRow,
          'SELECT tenant_id, workflow, environment, secret_name, revoked_at FROM webhooks WHERE hook_id = $1',
          [hookId],
        ),
      );
      if (hook === undefined || hook.revoked_at !== null)
        throw new PlatformError('not_found', 'There is no such hook.');
      const timestamp = header(request, WEBHOOK.headers.timestamp);
      const signature = header(request, WEBHOOK.headers.signature);
      const delivery = header(request, WEBHOOK.headers.delivery);
      if (timestamp === undefined || !/^\d{1,12}$/.test(timestamp))
        throw unauthenticated('The timestamp header is missing.');
      const skew = Math.abs(deps.clock.now().getTime() / 1000 - Number(timestamp));
      if (skew > WEBHOOK.toleranceSeconds)
        throw unauthenticated('The timestamp is outside the accepted window.');
      if (signature === undefined || !signature.startsWith(WEBHOOK.signaturePrefix)) {
        throw unauthenticated('The signature header is missing.');
      }
      const given = signature.slice(WEBHOOK.signaturePrefix.length);
      const secret = await signingSecret(deps, request, hookId, hook);
      if (!signatureMatches(signWebhook(secret, timestamp, body), given))
        throw unauthenticated('The signature does not match.');
      if (delivery !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(delivery)) {
        throw new PlatformError('validation', 'The delivery id is malformed.');
      }
      const replayed = await deps.db.tenant(hook.tenant_id, (sql) =>
        previousRun(sql, hookId, delivery, given),
      );
      if (replayed !== undefined)
        return reply.status(202).send(TriggerAcceptedSchema.parse({ runId: replayed }));
      let input: unknown;
      try {
        input = JSON.parse(body.toString('utf8'));
      } catch {
        throw new PlatformError('validation', 'The body is not JSON.');
      }
      const payload = JsonObjectSchema.safeParse(input);
      if (!payload.success) throw new PlatformError('validation', 'The body must be a JSON object.');
      const expiresAt = new Date(
        deps.clock.now().getTime() + 2 * WEBHOOK.toleranceSeconds * 1000,
      ).toISOString();
      const { run } = await runs.admit(
        {
          tenantId: hook.tenant_id,
          environment: hook.environment,
          workflow: hook.workflow,
          input: payload.data,
          initiator: `hook:${hookId}`,
          traceId: request.traceId,
          dedupe: (sql, runId) =>
            recordDelivery(sql, hook.tenant_id, hookId, delivery, given, runId, expiresAt),
        },
        new AbortController().signal,
      );
      return reply.status(202).send(TriggerAcceptedSchema.parse({ runId: run.runId }));
    });
  });
}

/** The hook's signing secret. Anything short of the secret under the expected name refuses the delivery. */
async function signingSecret(
  deps: Deps,
  request: FastifyRequest,
  hookId: string,
  hook: z.infer<typeof HookRow>,
): Promise<string> {
  const expected = webhookSecretName(deps.settings.stage, hook.tenant_id, hookId);
  if (hook.secret_name !== expected) {
    request.log.error(
      { code: 'isolation_violation', hookId, tenantId: hook.tenant_id },
      'webhook secret name does not match its tenant and hook',
    );
    throw new PlatformError('isolation_violation', 'The hook cannot verify deliveries.');
  }
  const secret = await deps.ports.webhookSecrets.read({ tenantId: hook.tenant_id, hookId });
  if (secret === undefined) {
    request.log.error({ hookId, tenantId: hook.tenant_id }, 'webhook signing secret is missing');
    throw new PlatformError('internal', 'The hook cannot verify deliveries.');
  }
  return secret;
}

async function previousRun(
  sql: Sql,
  hookId: string,
  delivery: string | undefined,
  signature: string,
): Promise<RunId | undefined> {
  if (delivery !== undefined) {
    const row = await sql.maybe(
      z.object({ run_id: RunIdSchema }),
      'SELECT run_id FROM webhook_deliveries WHERE hook_id = $1 AND delivery_id = $2',
      [hookId, delivery],
    );
    if (row !== undefined) return row.run_id;
  }
  const nonce = await sql.maybe(
    z.object({ result: RunIdSchema }),
    `SELECT result FROM used_nonces WHERE scope = 'webhook' AND nonce = $1`,
    [signature],
  );
  return nonce?.result;
}

/**
 * Records the delivery id and the signature in the run's transaction. If another request recorded them first,
 * its run is returned and this one starts nothing.
 */
async function recordDelivery(
  sql: Sql,
  tenantId: TenantId,
  hookId: string,
  delivery: string | undefined,
  signature: string,
  runId: RunId,
  expiresAt: string,
): Promise<RunId | undefined> {
  const existing = await previousRun(sql, hookId, delivery, signature);
  if (existing !== undefined) return existing;
  const nonce = await sql.many(
    z.object({ nonce: z.string() }),
    `INSERT INTO used_nonces (tenant_id, scope, nonce, result, expires_at) VALUES ($1, 'webhook', $2, $3, $4)
     ON CONFLICT (scope, nonce) DO NOTHING RETURNING nonce`,
    [tenantId, signature, runId, expiresAt],
  );
  if (nonce.length === 0) return previousRun(sql, hookId, delivery, signature);
  if (delivery !== undefined) {
    await sql.exec(
      `INSERT INTO webhook_deliveries (tenant_id, hook_id, delivery_id, run_id) VALUES ($1, $2, $3, $4)`,
      [tenantId, hookId, delivery, runId],
    );
  }
  return undefined;
}
