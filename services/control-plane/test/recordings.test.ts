import { allRoutes, PlatformError, RunIdSchema, recordedCallPrefix, TenantIdSchema } from '@bosun/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { indexRecordedCalls } from '../src/modules/policies/recordings.ts';
import { ok } from './support/api.ts';
import { envelope, queueMessage } from './support/events.ts';
import { createHarness, type Harness } from './support/harness.ts';
import { recordCall } from './support/recordings.ts';
import { completedRunEvents, liveInTest, machineArn, project, startRun } from './support/scenario.ts';

/**
 * Recorded calls for replay (TD-24, §6.6). The interceptors write the calls into the tenant's prefix; the
 * projector indexes them when a run ends (keys and times only); a replay reads them with the tenant's reader
 * session, and only its own.
 */

const hanse = TenantIdSchema.parse('hanse');
const northwind = TenantIdSchema.parse('northwind');
const NORTHWIND_RUN = RunIdSchema.parse('run_01JF4ZK8Q2N7M3X5V9B6C0D1NW');
const SHIPMENT = { reference: 'HF-SEA-20001' };
const CHARGE = { reference: 'HF-SEA-20001', chargeType: 'REWEIGH_FEE', amountMinor: 18_000, currency: 'EUR' };

let h: Harness;
let live: { bundleHash: string; sample: Record<string, unknown> };

beforeAll(async () => {
  h = await createHarness();
  live = await liveInTest(h);
}, 120_000);

afterAll(async () => {
  await h.close();
});

const IndexRow = z.object({
  tenant_id: z.string(),
  run_id: z.string(),
  environment: z.string(),
  call_count: z.coerce.number(),
  call_keys: z.array(z.string()),
  answer_keys: z.array(z.string()),
  first_call_at: z.union([z.date(), z.string()]).transform((value) => new Date(value).toISOString()),
  last_call_at: z.union([z.date(), z.string()]).transform((value) => new Date(value).toISOString()),
});

async function indexRows(tenantId: typeof hanse) {
  return h.db.tenant(tenantId, (sql) =>
    sql.many(IndexRow, 'SELECT * FROM recorded_sessions ORDER BY run_id'),
  );
}

/** A Hanse run that ends, with two recorded calls (a read and a write) and their answers. */
async function endedRunWithCalls(): Promise<string> {
  const runId = await startRun(h, live.sample);
  recordCall(h.ports.objects, {
    tenantId: hanse,
    runId,
    tool: 'tms___getShipment',
    input: SHIPMENT,
    at: '2026-12-13T09:00:00.000Z',
    answer: { verdict: 'allow', outcome: 'success' },
  });
  recordCall(h.ports.objects, {
    tenantId: hanse,
    runId,
    tool: 'tms___postCharge',
    lane: 'step',
    input: CHARGE,
    at: '2026-12-13T09:00:05.000Z',
    answer: { verdict: 'allow', outcome: 'success' },
  });
  await project(h, completedRunEvents(h, runId, live.bundleHash));
  return runId;
}

describe('indexing recorded calls when a run ends', () => {
  it('indexes the run’s calls for its own tenant only: keys, count and times, no content', async () => {
    const runId = await startRun(h, live.sample);
    const prefix = recordedCallPrefix(hanse, 'test', RunIdSchema.parse(runId));
    recordCall(h.ports.objects, {
      tenantId: hanse,
      runId,
      tool: 'tms___getShipment',
      input: SHIPMENT,
      at: '2026-12-13T09:00:00.000Z',
      answer: { verdict: 'allow', outcome: 'success' },
    });
    recordCall(h.ports.objects, {
      tenantId: hanse,
      runId,
      tool: 'tms___postCharge',
      lane: 'step',
      input: CHARGE,
      at: '2026-12-13T09:00:05.000Z',
    });
    // The same run id under Northwind's prefix, and a stray object in the run's prefix: neither is indexed.
    recordCall(h.ports.objects, {
      tenantId: northwind,
      runId,
      tool: 'tms___getShipment',
      input: { reference: 'NW-1' },
      at: '2026-12-13T09:00:01.000Z',
    });
    h.ports.objects.put(`${prefix}notes.txt`, 'not a call', 'text/plain');

    const events = completedRunEvents(h, runId, live.bundleHash);
    // Nothing is indexed before the run ends.
    await project(h, events.slice(0, -1));
    expect((await indexRows(hanse)).filter((row) => row.run_id === runId)).toEqual([]);
    await project(h, events.slice(-1));

    const rows = (await indexRows(hanse)).filter((row) => row.run_id === runId);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({
      tenant_id: 'hanse',
      environment: 'test',
      call_count: 2,
      first_call_at: '2026-12-13T09:00:00.000Z',
      last_call_at: '2026-12-13T09:00:05.000Z',
    });
    expect(row?.call_keys).toHaveLength(2);
    expect(row?.answer_keys).toHaveLength(1);
    expect(
      [...(row?.call_keys ?? []), ...(row?.answer_keys ?? [])].every((key) => key.startsWith(prefix)),
    ).toBe(true);
    // Metadata only: nothing of a call's input reaches the registry.
    const stored = await h.db.pg.query('SELECT * FROM recorded_sessions WHERE run_id = $1', [runId]);
    expect(JSON.stringify(stored.rows)).not.toContain('HF-SEA-20001');
    // The listing was made with Hanse's session, of Hanse's prefix.
    expect(h.ports.objects.reads).toContainEqual({ tenantId: hanse, key: prefix });
    // Northwind sees no row of it.
    expect((await indexRows(northwind)).filter((candidate) => candidate.run_id === runId)).toEqual([]);

    // A redelivered run end writes the same row again.
    await project(h, events.slice(-1));
    expect((await indexRows(hanse)).filter((candidate) => candidate.run_id === runId)).toEqual(rows);
  });

  it('indexes nothing for a run without recorded calls', async () => {
    const runId = await startRun(h, live.sample);
    await project(h, completedRunEvents(h, runId, live.bundleHash));
    expect((await indexRows(hanse)).filter((row) => row.run_id === runId)).toEqual([]);
  });

  it('leaves the run end on the queue when the listing fails, and indexes it on redelivery', async () => {
    const runId = await startRun(h, live.sample);
    recordCall(h.ports.objects, {
      tenantId: hanse,
      runId,
      tool: 'tms___getShipment',
      input: SHIPMENT,
      at: '2026-12-13T09:10:00.000Z',
    });
    const events = completedRunEvents(h, runId, live.bundleHash);
    await project(h, events.slice(0, -1));
    const last = events.at(-1);
    if (last === undefined) throw new Error('no run end');
    const message = queueMessage(envelope(last, { resources: [machineArn()] }), 'm-end');
    const listObjects = h.ports.objects.listObjects.bind(h.ports.objects);
    h.ports.objects.listObjects = async () => {
      throw new Error('AccessDenied');
    };
    try {
      expect(await h.services.projector.handle(message)).toBe(false);
    } finally {
      h.ports.objects.listObjects = listObjects;
    }
    // The projection itself is applied; only the index waits for the redelivery.
    const run = allRoutes.getRun.response.parse(await ok(h, 'dev', 'getRun', { params: { runId } }));
    expect(run.run.status).toBe('completed');
    expect(await h.services.projector.handle(message)).toBe(true);
    expect((await indexRows(hanse)).filter((row) => row.run_id === runId)).toHaveLength(1);
  });
});

describe('replaying recorded calls', () => {
  it('replays the pack’s fixtures while the tenant has no recordings', async () => {
    const replay = await h.services.policies.replaySessions(northwind, 'prod');
    expect(replay).toMatchObject({ synthetic: true, source: 'pack_fixtures' });
    expect(replay.sessions.every((session) => session.synthetic)).toBe(true);
  });

  it('replays the tenant’s own recorded calls once it has some, as recorded and not synthetic', async () => {
    const runId = await endedRunWithCalls();
    // A renewed policy session is a session of its own; a call of an invalidated session belongs to none.
    recordCall(h.ports.objects, {
      tenantId: hanse,
      runId,
      tool: 'tms___getShipment',
      input: SHIPMENT,
      at: '2026-12-13T09:00:07.000Z',
      answer: { verdict: 'session_invalidated', outcome: 'not_sent' },
    });
    recordCall(h.ports.objects, {
      tenantId: hanse,
      runId,
      tool: 'tms___getShipment',
      input: SHIPMENT,
      at: '2026-12-13T09:00:08.000Z',
      gen: 1,
      answer: { verdict: 'deny', outcome: 'not_sent' },
    });
    await indexRecordedCalls(h.deps, {
      tenantId: hanse,
      environment: 'test',
      runId: RunIdSchema.parse(runId),
    });

    const replay = await h.services.policies.replaySessions(hanse, 'test');
    expect(replay).toMatchObject({ synthetic: false, source: 'tenant_recordings' });
    const first = replay.sessions.find((session) => session.id === runId);
    expect(first).toEqual({
      id: runId,
      synthetic: false,
      title: `Run ${runId}`,
      calls: [
        {
          at: '2026-12-13T09:00:00.000Z',
          lane: 'agent',
          tool: 'tms___getShipment',
          input: SHIPMENT,
          respondedAt: '2026-12-13T09:00:01.000Z',
        },
        {
          at: '2026-12-13T09:00:05.000Z',
          lane: 'step',
          tool: 'tms___postCharge',
          input: CHARGE,
          respondedAt: '2026-12-13T09:00:06.000Z',
        },
      ],
    });
    const renewed = replay.sessions.find((session) => session.id === `${runId}-g1`);
    // A denied call was made and is replayed, without a response.
    expect(renewed?.calls).toEqual([
      { at: '2026-12-13T09:00:08.000Z', lane: 'agent', tool: 'tms___getShipment', input: SHIPMENT },
    ]);

    // The variant report says where its sessions came from.
    const report = allRoutes.getVariantReport.response.parse(
      await ok(h, 'sam', 'getVariantReport', { params: { variantId: 'variant_run_fee_limit_50000' } }),
    );
    expect(report.replay).toMatchObject({ synthetic: false, source: 'tenant_recordings' });
    expect(report.replay.sessions.map((session) => session.sessionId)).toEqual(
      replay.sessions.map((session) => session.id),
    );
  });

  it('skips a recorded object that does not describe the call its key names', async () => {
    const runId = await endedRunWithCalls();
    const [row] = (await indexRows(hanse)).filter((candidate) => candidate.run_id === runId);
    const [firstKey] = row?.call_keys ?? [];
    if (firstKey === undefined) throw new Error('no call indexed');
    // The object at the first key now claims another run.
    const record = JSON.parse(h.ports.objects.text(firstKey) ?? '{}');
    h.ports.objects.put(
      firstKey,
      JSON.stringify({ ...record, runId: 'run_01JF4ZK8Q2N7M3X5V9B6C0D1ZZ' }),
      'application/json',
    );
    const replay = await h.services.policies.replaySessions(hanse, 'test');
    const session = replay.sessions.find((candidate) => candidate.id === runId);
    expect(session?.calls.map((call) => call.tool)).toEqual(['tms___postCharge']);
  });

  it('a Northwind replay reads only Northwind’s prefix, never Hanse’s', async () => {
    await endedRunWithCalls();
    recordCall(h.ports.objects, {
      tenantId: northwind,
      runId: NORTHWIND_RUN,
      tool: 'tms___getShipment',
      input: { reference: 'NW-SEA-1' },
      at: '2026-12-13T09:30:00.000Z',
      answer: { verdict: 'allow', outcome: 'success' },
    });
    await indexRecordedCalls(h.deps, { tenantId: northwind, environment: 'test', runId: NORTHWIND_RUN });

    const before = h.ports.objects.reads.length;
    const replay = await h.services.policies.replaySessions(northwind, 'test');
    const reads = h.ports.objects.reads.slice(before);
    expect(replay.source).toBe('tenant_recordings');
    expect(replay.sessions.map((session) => session.id)).toEqual([NORTHWIND_RUN]);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((read) => read.tenantId === northwind && read.key.startsWith('northwind/test/'))).toBe(
      true,
    );
    expect(JSON.stringify(replay.sessions)).not.toContain('HF-SEA');
  });

  it('refuses, before any read, an index row of Northwind’s that points into Hanse’s prefix', async () => {
    const runId = await endedRunWithCalls();
    const [hanseRow] = (await indexRows(hanse)).filter((row) => row.run_id === runId);
    if (hanseRow === undefined) throw new Error('no Hanse row');
    const planted = RunIdSchema.parse('run_01JF4ZK8Q2N7M3X5V9B6C0D1PQ');
    await h.db.tenant(northwind, (sql) =>
      sql.exec(
        `INSERT INTO recorded_sessions (tenant_id, run_id, environment, call_count, call_keys, answer_keys,
                                        first_call_at, last_call_at)
         VALUES ('northwind', $1, 'test', $2, $3, '{}', now(), now())`,
        [planted, hanseRow.call_keys.length, hanseRow.call_keys],
      ),
    );
    const before = h.ports.objects.reads.length;
    const refused = await h.services.policies
      .replaySessions(northwind, 'test')
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(PlatformError);
    expect((refused as PlatformError).code).toBe('isolation_violation');
    expect(h.ports.objects.reads.slice(before)).toEqual([]);
    await h.db.tenant(northwind, (sql) =>
      sql.exec('DELETE FROM recorded_sessions WHERE run_id = $1', [planted]),
    );
  });

  it('row-level security keeps a tenant from writing an index row for another tenant', async () => {
    await expect(
      h.db.tenant(northwind, (sql) =>
        sql.exec(
          `INSERT INTO recorded_sessions (tenant_id, run_id, environment, call_count, call_keys, answer_keys,
                                          first_call_at, last_call_at)
           VALUES ('hanse', 'run_01JF4ZK8Q2N7M3X5V9B6C0D1XX', 'test', 1, '{"hanse/x"}', '{}', now(), now())`,
        ),
      ),
    ).rejects.toThrow(/row-level security/);
  });
});
