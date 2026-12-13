import {
  type Environment,
  PlatformError,
  type RecordedCallAnswer,
  RecordedCallAnswerSchema,
  type RecordedCallObject,
  RecordedCallObjectSchema,
  type RunId,
  RunIdSchema,
  recordedCallAnswerKey,
  recordedCallKey,
  recordedCallPrefix,
  type TenantId,
} from '@bosun/contracts';
import { type RecordedCall, type RecordedSession, RecordedSessionSchema } from '@bosun/policy-kit';
import { z } from 'zod';
import { isoColumn, textArray } from '../../db/db.ts';
import type { Deps } from '../../deps.ts';
import type { ListedObject } from '../../ports/aws.ts';

/**
 * The tenant's recorded calls (TD-24, §6.6), which replays of a candidate policy run on. The interceptors write
 * one object per call and one per answer under the run's payload prefix (`recordedCallKey`); the inputs stay
 * there, in the tenant's prefix and under the bucket's retention. The registry keeps an index of them only: the
 * run, the environment, the number of calls, the object keys and the time range (`recorded_sessions`). At replay
 * time the objects are read with the tenant's `reader` session and never written to the registry.
 *
 * Rejected: copying the inputs into the registry, which would put a tenant's business data in the shared pool
 * database and keep it outside the bucket's retention.
 */

/** At most this many runs are replayed: the most recent ones of the environment. */
export const REPLAY_RUN_LIMIT = 50;
/** The keys of at most this many calls of a run are indexed (the first ones); the migration holds the same. */
export const INDEXED_CALLS_PER_RUN = 500;
/** At most this many calls are read for one replay, newest runs first. */
export const REPLAY_CALL_LIMIT = 2000;
/** Objects read at once. */
const READ_CONCURRENCY = 16;

const CALL_NAME = /^([0-9a-f]{64})\.json$/;
const ANSWER_NAME = /^([0-9a-f]{64})\.answer\.json$/;

/** One call of a recorded session, as the policy kit evaluates it. */
const ReplayCallSchema = RecordedSessionSchema.shape.calls.element;

const IndexRow = z.object({
  run_id: RunIdSchema,
  call_keys: textArray,
  answer_keys: textArray,
});

export interface RecordedCallIndex {
  readonly runId: RunId;
  readonly callCount: number;
  readonly callKeys: readonly string[];
  readonly answerKeys: readonly string[];
  readonly firstCallAt: string;
  readonly lastCallAt: string;
}

/** What the listing of a run's `calls/` prefix holds, in call order; undefined when it holds no call. */
export function indexOfListing(
  prefix: string,
  runId: RunId,
  listed: readonly ListedObject[],
): RecordedCallIndex | undefined {
  const calls: ListedObject[] = [];
  const answerKeys: string[] = [];
  for (const object of listed) {
    if (!object.key.startsWith(prefix)) continue;
    const name = object.key.slice(prefix.length);
    if (CALL_NAME.test(name)) calls.push(object);
    else if (ANSWER_NAME.test(name)) answerKeys.push(object.key);
  }
  if (calls.length === 0) return undefined;
  calls.sort((a, b) => a.lastModified.localeCompare(b.lastModified) || a.key.localeCompare(b.key));
  const kept = calls.slice(0, INDEXED_CALLS_PER_RUN);
  const tags = new Set(kept.map((call) => call.key.slice(prefix.length, prefix.length + 64)));
  return {
    runId,
    callCount: calls.length,
    callKeys: kept.map((call) => call.key),
    answerKeys: answerKeys.filter((key) => tags.has(key.slice(prefix.length, prefix.length + 64))).sort(),
    firstCallAt: kept[0]?.lastModified ?? '',
    lastCallAt: calls.at(-1)?.lastModified ?? '',
  };
}

/**
 * Indexes the recorded calls of a run that ended: lists its `calls/` prefix with the tenant's `reader` session,
 * then writes the index row in the tenant's transaction, so row-level security decides where it lands. The S3
 * listing runs outside any transaction. Idempotent: a redelivered run end writes the same row again.
 */
export async function indexRecordedCalls(
  deps: Deps,
  scope: { tenantId: TenantId; environment: Environment; runId: RunId; signal?: AbortSignal },
): Promise<RecordedCallIndex | undefined> {
  const prefix = recordedCallPrefix(scope.tenantId, scope.environment, scope.runId);
  const listed = await deps.ports.objects.listObjects({
    tenantId: scope.tenantId,
    prefix,
    ...(scope.signal === undefined ? {} : { signal: scope.signal }),
  });
  const index = indexOfListing(prefix, scope.runId, listed);
  if (index === undefined) return undefined;
  await deps.db.tenant(scope.tenantId, (sql) =>
    sql.exec(
      `INSERT INTO recorded_sessions (tenant_id, run_id, environment, call_count, call_keys, answer_keys,
                                      first_call_at, last_call_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (tenant_id, run_id) DO UPDATE SET
         call_count = EXCLUDED.call_count, call_keys = EXCLUDED.call_keys, answer_keys = EXCLUDED.answer_keys,
         first_call_at = EXCLUDED.first_call_at, last_call_at = EXCLUDED.last_call_at, indexed_at = now()`,
      [
        scope.tenantId,
        scope.runId,
        scope.environment,
        index.callCount,
        index.callKeys,
        index.answerKeys,
        index.firstCallAt,
        index.lastCallAt,
      ],
    ),
  );
  return index;
}

async function mapLimited<Item, Result>(
  items: readonly Item[],
  limit: number,
  work: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const results: Result[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index] as Item;
      results[index] = await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function isolation(): PlatformError {
  return new PlatformError(
    'isolation_violation',
    'A recorded call outside the tenant environment’s own prefix was indexed; nothing was read.',
  );
}

/**
 * The sessions of the tenant's newest recorded runs of an environment, read from its own prefix with its
 * `reader` session. A policy session is one session: a run whose session was renewed after a temporal policy
 * changed has one per generation, and a call the engine refused because its session was invalidated belongs to
 * none and is left out. A call answered without error has `respondedAt`, which temporal rules count. An object
 * that is missing or does not describe the call its key names is skipped; an index row that points outside the
 * tenant environment's prefix is an isolation violation and nothing is read.
 */
export async function loadRecordedSessions(
  deps: Deps,
  scope: { tenantId: TenantId; environment: Environment; signal?: AbortSignal },
): Promise<RecordedSession[]> {
  const rows = await deps.db.tenant(scope.tenantId, (sql) =>
    sql.many(
      IndexRow.extend({ last_call_at: isoColumn }),
      `SELECT run_id, call_keys, answer_keys, last_call_at FROM recorded_sessions WHERE environment = $1
        ORDER BY last_call_at DESC, run_id DESC LIMIT ${REPLAY_RUN_LIMIT}`,
      [scope.environment],
    ),
  );
  // Every key is checked before the first read: a row of this tenant can name only its own run's prefix.
  for (const row of rows) {
    const prefix = recordedCallPrefix(scope.tenantId, scope.environment, row.run_id);
    if (![...row.call_keys, ...row.answer_keys].every((key) => key.startsWith(prefix))) throw isolation();
  }
  const chosen: z.infer<typeof IndexRow>[] = [];
  let budget = REPLAY_CALL_LIMIT;
  for (const row of rows) {
    if (row.call_keys.length > budget) break;
    budget -= row.call_keys.length;
    chosen.push(row);
  }

  const read = async (key: string): Promise<unknown> => {
    try {
      const object = await deps.ports.objects.getObject({
        tenantId: scope.tenantId,
        key,
        ...(scope.signal === undefined ? {} : { signal: scope.signal }),
      });
      return object === undefined ? undefined : JSON.parse(new TextDecoder().decode(object.body));
    } catch (error) {
      if (error instanceof SyntaxError) return undefined;
      if (error instanceof PlatformError) throw error;
      throw new PlatformError('upstream_timeout', 'The recorded calls could not be read; try again.', {
        cause: error,
      });
    }
  };

  const sessions: RecordedSession[] = [];
  for (const row of chosen) {
    const runId = row.run_id;
    const [calls, answers] = await Promise.all([
      mapLimited(row.call_keys, READ_CONCURRENCY, async (key) => ({ key, value: await read(key) })),
      mapLimited(row.answer_keys, READ_CONCURRENCY, async (key) => ({ key, value: await read(key) })),
    ]);
    const answerOf = new Map<string, RecordedCallAnswer>();
    for (const { key, value } of answers) {
      const parsed = RecordedCallAnswerSchema.safeParse(value);
      if (!parsed.success || parsed.data.runId !== runId) continue;
      if (key !== recordedCallAnswerKey(scope.tenantId, scope.environment, runId, parsed.data.requestTag))
        continue;
      answerOf.set(parsed.data.requestTag, parsed.data);
    }
    const bySession = new Map<string, { record: RecordedCallObject; call: RecordedCall }[]>();
    for (const { key, value } of calls) {
      const parsed = RecordedCallObjectSchema.safeParse(value);
      if (!parsed.success) continue;
      const record = parsed.data;
      const own =
        record.tenantId === scope.tenantId &&
        record.environment === scope.environment &&
        record.runId === runId &&
        key === recordedCallKey(scope.tenantId, scope.environment, runId, record.requestTag);
      if (!own) continue;
      const answer = answerOf.get(record.requestTag);
      if (answer?.verdict === 'session_invalidated') continue;
      const call = ReplayCallSchema.safeParse({
        at: record.at,
        lane: record.lane,
        tool: record.tool,
        input: record.input,
        ...(answer?.outcome === 'success' ? { respondedAt: answer.answeredAt } : {}),
      });
      // An input the policy kit cannot evaluate (a null, a fraction) is not replayed.
      if (!call.success) continue;
      const group = bySession.get(record.policySessionId) ?? [];
      group.push({ record, call: call.data });
      bySession.set(record.policySessionId, group);
    }
    for (const [sessionId, group] of [...bySession.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      group.sort(
        (a, b) =>
          a.record.at.localeCompare(b.record.at) || a.record.requestTag.localeCompare(b.record.requestTag),
      );
      sessions.push(
        RecordedSessionSchema.parse({
          id: sessionId,
          synthetic: false,
          title: sessionId === runId ? `Run ${runId}` : `Run ${runId}, session ${sessionId}`,
          calls: group.map((entry) => entry.call),
        }),
      );
    }
  }
  return sessions;
}
