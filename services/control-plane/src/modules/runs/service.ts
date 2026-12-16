import {
  type AuditVerification,
  AuditVerificationSchema,
  auditObjectPrefix,
  type Environment,
  type JsonObject,
  JsonValueSchema,
  PlatformError,
  type RunCost,
  type RunEvent,
  RunExecutionInputSchema,
  type RunId,
  RunIdSchema,
  type RunStatus,
  type RunSummary,
  type RunTrace,
  Sha256HexSchema,
  type StepRecord,
  type TenantId,
  triggerObjectKey,
  WorkflowNameSchema,
  WorkflowSpecSchema,
} from '@bosun/contracts';
import {
  buildRunTrace,
  PriceTableSchema,
  runCostFromEvents,
  utf8Bytes,
  utf8Text,
  validateJsonSchema,
  verifyChain,
} from '@bosun/core';
import { z } from 'zod';
import { intColumn, type Sql } from '../../db/db.ts';
import type { Deps } from '../../deps.ts';
import type { AuthContext } from '../../http/auth.ts';
import { recordAudit } from '../../lib/audit.ts';
import { newId } from '../../lib/ids.ts';
import { conflict, decodeCursor, encodeCursor, invalid, notFound } from '../common.ts';
import { findVersion, liveVersion, stateMachineArnOf } from '../workflows/repository.ts';
import { enqueue, type OutboxRelay } from './outbox.ts';
import {
  FINAL_STATUSES,
  findRun,
  RUN_COLUMNS,
  RunRow,
  runEvents,
  runSteps,
  toRunSummary,
} from './repository.ts';

/** Tool calls are not priced yet: the executor records model cost per call, the gateway's price is not configured. */
const PRICES = PriceTableSchema.parse({ models: {} });

export interface AdmissionRequest {
  readonly tenantId: TenantId;
  readonly environment: Environment;
  readonly workflow: string;
  readonly version?: number | undefined;
  readonly input: JsonObject;
  /** The user id of a person, or `hook:<id>` for a webhook delivery. */
  readonly initiator: string;
  readonly traceId: string;
  /** Records that must be written in the run's transaction (a webhook's delivery id), or the run they found. */
  readonly dedupe?: (sql: Sql, runId: RunId) => Promise<RunId | undefined>;
}

export class RunsService {
  readonly #deps: Deps;
  readonly #relay: OutboxRelay;

  constructor(deps: Deps, relay: OutboxRelay) {
    this.#deps = deps;
    this.#relay = relay;
  }

  /**
   * Admits a run: checks the payload against the trigger's schema, the tenant's monthly budget, its concurrent
   * runs and its start rate; stores the payload in the tenant's prefix and records the run with the call that
   * starts its execution in one transaction. The execution is named after the run, so starting twice is harmless.
   */
  async admit(
    request: AdmissionRequest,
    signal: AbortSignal,
  ): Promise<{ run: RunSummary; started: boolean }> {
    const { tenantId, environment } = request;
    const now = this.#deps.clock.now();
    const runId = RunIdSchema.parse(newId('run', now));
    const plan = await this.#deps.db.tenant(tenantId, async (sql) => {
      const version =
        request.version === undefined
          ? await liveVersion(sql, request.workflow, environment)
          : await findVersion(sql, request.workflow, request.version);
      if (version === undefined) throw notFound(`A version of ${request.workflow} live in ${environment}`);
      const stateMachineVersionArn = stateMachineArnOf(version, environment);
      if (stateMachineVersionArn === null)
        throw conflict(`Version ${version.version} is not deployed in ${environment}.`);
      const spec = WorkflowSpecSchema.parse(version.spec);
      const schema = version.schemas[spec.trigger.schema];
      if (schema !== undefined) {
        const validation = validateJsonSchema(schema, request.input);
        if (!validation.valid) {
          throw invalid('The payload does not match the trigger schema.', {
            issues: validation.errors
              .slice(0, 20)
              .map((error) => ({ path: error.path, message: error.message })),
          });
        }
      }
      await this.#checkAdmission(sql, tenantId, now);
      return { version, stateMachineVersionArn };
    });
    const triggerRef = triggerObjectKey(tenantId, environment, runId);
    await this.#deps.ports.objects.putPayload({
      tenantId,
      environment,
      key: triggerRef,
      body: utf8Bytes(JSON.stringify(request.input)),
      contentType: 'application/json',
      signal,
    });
    const recorded = await this.#deps.db.tenant(tenantId, async (sql) => {
      const existing = request.dedupe === undefined ? undefined : await request.dedupe(sql, runId);
      if (existing !== undefined) return { runId: existing, outboxId: undefined };
      await sql.exec(
        `INSERT INTO runs (tenant_id, run_id, environment, workflow, version, status, initiator, trigger_ref,
                           state_machine_version_arn, trace_id, started_at)
         VALUES ($1, $2, $3, $4, $5, 'queued', $6, $7, $8, $9, $10)`,
        [
          tenantId,
          runId,
          environment,
          plan.version.name,
          plan.version.version,
          request.initiator,
          triggerRef,
          plan.stateMachineVersionArn,
          request.traceId,
          now.toISOString(),
        ],
      );
      const outboxId = await enqueue(
        sql,
        tenantId,
        {
          kind: 'start_execution',
          environment,
          runId,
          stateMachineVersionArn: plan.stateMachineVersionArn,
          input: RunExecutionInputSchema.parse({
            initiator: request.initiator.slice(0, 128),
            triggerRef,
            traceId: request.traceId,
          }),
        },
        now,
      );
      return { runId, outboxId };
    });
    if (recorded.outboxId !== undefined) await this.#relay.dispatch(tenantId, recorded.outboxId, signal);
    const run = await this.#deps.db.tenant(tenantId, (sql) => findRun(sql, recorded.runId));
    if (run === undefined) throw notFound('The run');
    return { run: toRunSummary(run), started: recorded.outboxId !== undefined };
  }

  /** Budget, concurrency and rate, from the registry, inside the run's transaction. */
  async #checkAdmission(sql: Sql, tenantId: TenantId, now: Date): Promise<void> {
    const limits = await sql.one(
      z.object({
        monthly_budget_micro_usd: intColumn,
        max_concurrent_runs: intColumn,
        runs_per_minute: intColumn,
      }),
      'SELECT monthly_budget_micro_usd, max_concurrent_runs, runs_per_minute FROM tenants WHERE tenant_id = $1',
      [tenantId],
    );
    const usage = await sql.one(
      z.object({ spent: intColumn, active: intColumn, recent: intColumn }),
      `SELECT coalesce(sum(cost_micro_usd) FILTER (WHERE started_at >= date_trunc('month', $1::timestamptz)), 0) AS spent,
              count(*) FILTER (WHERE status IN ('queued', 'running', 'parked')) AS active,
              count(*) FILTER (WHERE started_at > $1::timestamptz - interval '1 minute') AS recent
         FROM runs`,
      [now.toISOString()],
    );
    if (usage.spent >= limits.monthly_budget_micro_usd) {
      throw new PlatformError('budget_exceeded', 'The tenant has spent its budget for this month.');
    }
    if (usage.active >= limits.max_concurrent_runs) {
      throw new PlatformError('rate_limited', 'The tenant has as many runs in progress as it may have.');
    }
    if (usage.recent >= limits.runs_per_minute) {
      throw new PlatformError('rate_limited', 'The tenant started as many runs this minute as it may.');
    }
  }

  async start(
    auth: AuthContext,
    request: { environment: Environment; workflow: string; version?: number | undefined; input: JsonObject },
    traceId: string,
    signal: AbortSignal,
  ): Promise<RunSummary> {
    const { run } = await this.admit(
      { tenantId: auth.tenant.tenantId, ...request, initiator: auth.userId, traceId },
      signal,
    );
    await this.#deps.db.tenant(auth.tenant.tenantId, (sql) =>
      recordAudit(sql, {
        tenantId: auth.tenant.tenantId,
        actor: auth.userId,
        action: 'run.started',
        subject: run.runId,
        at: this.#deps.clock.now(),
      }),
    );
    return run;
  }

  async list(
    auth: AuthContext,
    query: {
      environment?: Environment | undefined;
      status?: RunStatus | undefined;
      workflow?: string | undefined;
      limit: number;
      cursor?: string | undefined;
    },
  ): Promise<{ runs: RunSummary[]; nextCursor?: string }> {
    const after = decodeCursor(query.cursor);
    const rows = await this.#deps.db.tenant(auth.tenant.tenantId, (sql) =>
      sql.many(
        RunRow,
        `SELECT ${RUN_COLUMNS} FROM runs
          WHERE ($1::text IS NULL OR environment = $1) AND ($2::text IS NULL OR status = $2) AND ($3::text IS NULL OR workflow = $3)
            AND ($4::timestamptz IS NULL OR (started_at, run_id) < ($4::timestamptz, $5::text))
          ORDER BY started_at DESC, run_id DESC LIMIT $6`,
        [
          query.environment ?? null,
          query.status ?? null,
          query.workflow ?? null,
          after?.at ?? null,
          after?.id ?? '',
          query.limit + 1,
        ],
      ),
    );
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      runs: page.map(toRunSummary),
      ...(rows.length > query.limit && last !== undefined
        ? { nextCursor: encodeCursor(last.started_at, last.run_id) }
        : {}),
    };
  }

  async #run(sql: Sql, runId: string): Promise<RunRow> {
    const run = await findRun(sql, runId);
    if (run === undefined) throw notFound('The run');
    return run;
  }

  async get(auth: AuthContext, runId: RunId): Promise<{ run: RunSummary; steps: StepRecord[] }> {
    return this.#deps.db.tenant(auth.tenant.tenantId, async (sql) => {
      const run = await this.#run(sql, runId);
      return { run: toRunSummary(run), steps: await runSteps(sql, runId) };
    });
  }

  /** One batch of events after a sequence number. `complete` once the run is final and nothing is left. */
  async events(
    tenantId: TenantId,
    runId: RunId,
    after: number,
    limit: number,
  ): Promise<{ events: RunEvent[]; lastSeq: number; complete: boolean }> {
    return this.#deps.db.tenant(tenantId, async (sql) => {
      const run = await this.#run(sql, runId);
      const events = await runEvents(sql, runId, after, limit);
      const lastSeq = events.at(-1)?.seq ?? after;
      const final = FINAL_STATUSES.includes(run.status);
      const remaining = await sql.one(
        z.object({ count: intColumn }),
        'SELECT count(*) AS count FROM run_events WHERE run_id = $1 AND seq > $2',
        [runId, lastSeq],
      );
      return { events, lastSeq, complete: final && remaining.count === 0 };
    });
  }

  /** Marks the run cancelled and relays the stop of its execution. */
  async cancel(auth: AuthContext, runId: RunId, reason: string, signal: AbortSignal): Promise<RunSummary> {
    const tenantId = auth.tenant.tenantId;
    const now = this.#deps.clock.now();
    const outboxId = await this.#deps.db.tenant(tenantId, async (sql) => {
      const run = await findRun(sql, runId, true);
      if (run === undefined) throw notFound('The run');
      if (FINAL_STATUSES.includes(run.status)) throw conflict(`The run is already ${run.status}.`);
      await sql.exec(
        `UPDATE runs SET status = 'cancelled', ended_at = $2, cancel_requested_by = $3 WHERE run_id = $1`,
        [runId, now.toISOString(), auth.userId],
      );
      await recordAudit(sql, {
        tenantId,
        actor: auth.userId,
        action: 'run.cancelled',
        subject: runId,
        details: { reason },
        at: now,
      });
      return enqueue(
        sql,
        tenantId,
        {
          kind: 'stop_execution',
          environment: run.environment,
          runId,
          workflow: WorkflowNameSchema.parse(run.workflow),
          cause: reason,
        },
        now,
      );
    });
    await this.#relay.dispatch(tenantId, outboxId, signal);
    return this.#deps.db.tenant(tenantId, async (sql) => toRunSummary(await this.#run(sql, runId)));
  }

  async trace(auth: AuthContext, runId: RunId): Promise<RunTrace> {
    return this.#deps.db.tenant(auth.tenant.tenantId, async (sql) => {
      const run = await this.#run(sql, runId);
      const events = await runEvents(sql, runId);
      const trace = buildRunTrace(runId, events);
      // Before the first event arrives the trace is the registry's view of the run with nothing in it.
      return trace === undefined
        ? { run: toRunSummary(run), runEvents: [], steps: [] }
        : { ...trace, run: toRunSummary(run) };
    });
  }

  async cost(auth: AuthContext, runId: RunId): Promise<RunCost> {
    return this.#deps.db.tenant(auth.tenant.tenantId, async (sql) => {
      await this.#run(sql, runId);
      return runCostFromEvents(runId, await runEvents(sql, runId), PRICES);
    });
  }

  /**
   * Walks the run's audit chain in the tenant's Object Lock bucket (reader role, tenant session) and compares
   * its end with the hash the registry stored when the run ended.
   */
  async verifyAudit(auth: AuthContext, runId: RunId, signal: AbortSignal): Promise<AuditVerification> {
    const tenantId = auth.tenant.tenantId;
    const { run, registryHash } = await this.#deps.db.tenant(tenantId, async (sql) => {
      const found = await this.#run(sql, runId);
      const pointer = await sql.maybe(
        z.object({ final_hash: z.string() }),
        'SELECT final_hash FROM audit_pointers WHERE run_id = $1',
        [runId],
      );
      return { run: found, registryHash: pointer?.final_hash ?? found.audit_hash ?? undefined };
    });
    const objects = this.#deps.ports.objects;
    const keys = await objects.listKeys({
      tenantId,
      prefix: auditObjectPrefix(tenantId, run.environment, runId),
      signal,
    });
    const records: unknown[] = [];
    let retainUntil: string | undefined;
    for (const key of keys) {
      const object = await objects.getObject({ tenantId, key, signal });
      if (object === undefined) continue;
      const parsed = JsonValueSchema.safeParse(safeJson(utf8Text(object.body)));
      records.push(parsed.success ? parsed.data : null);
      retainUntil = object.retainUntil ?? retainUntil;
    }
    const result = verifyChain(
      records,
      registryHash === undefined ? undefined : Sha256HexSchema.parse(registryHash),
    );
    return AuditVerificationSchema.parse({
      runId,
      verified: result.verified && records.length > 0,
      recordCount: result.recordCount,
      ...(result.verified
        ? result.chainHash === undefined
          ? {}
          : { chainHash: result.chainHash }
        : { brokenAt: result.brokenAt }),
      ...(registryHash === undefined ? {} : { registryHash }),
      ...(retainUntil === undefined ? {} : { retainUntil }),
      verifiedAt: this.#deps.clock.now().toISOString(),
    });
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
