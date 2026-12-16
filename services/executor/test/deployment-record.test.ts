import { DEFAULT_PORT, deploymentRecordObjectKey, type JsonObject, STEP_ERRORS } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import { TENANT, TMS_CONNECTION } from '../../interceptor/test/support/fixtures.ts';
import { runTask } from '../src/dispatch.ts';
import type { ExecutorDeps } from '../src/ports.ts';
import {
  AUTHOR,
  type ExecutorHarness,
  executorHarness,
  failure,
  itemTask,
  portOf,
  runToForeach,
  signal,
  stepTask,
  taskInput,
} from './support/harness.ts';

/**
 * A warm executor keeps the deployment record for a minute. A promotion or a newly connected target inside
 * that minute must not be refused: a lookup that misses reads the record again, once, before it refuses.
 */

const RECORD_KEY = deploymentRecordObjectKey(TENANT, 'test');

/** Changes the deployment record in the bucket, as the control plane's deployer rewrites it. */
function deploy(
  x: ExecutorHarness,
  change: (record: { connections: JsonObject; bundles: JsonObject }) => void,
) {
  const record = JSON.parse(x.h.objects.objects.get(RECORD_KEY) ?? 'null') as {
    connections: JsonObject;
    bundles: JsonObject;
  };
  change(record);
  x.h.objects.objects.set(RECORD_KEY, JSON.stringify(record));
}

/** The harness's dependencies, counting how often a task reads the deployment record from the bucket. */
function countingReads(x: ExecutorHarness): { readonly deps: ExecutorDeps; readonly reads: () => number } {
  let reads = 0;
  const deps: ExecutorDeps = {
    ...x.deps,
    tenants: {
      scopeFor(tenantId, scopeSignal) {
        const scope = x.deps.tenants.scopeFor(tenantId, scopeSignal);
        return {
          ...scope,
          objects: {
            ...scope.objects,
            getText: async (key) => {
              if (key === RECORD_KEY) reads += 1;
              return scope.objects.getText(key);
            },
          },
        };
      },
    },
  };
  return { deps, reads: () => reads };
}

describe('the deployment record a warm executor has cached', () => {
  it('is read again once when a target was connected after it was cached, and the call carries it', async () => {
    const x = executorHarness();
    const { deps, reads } = countingReads(x);
    deploy(x, (record) => {
      delete record.connections.tms;
    });
    await runTask(deps, stepTask(x, 'extract'), signal());
    expect(reads()).toBe(1);

    deploy(x, (record) => {
      record.connections.tms = TMS_CONNECTION;
    });
    // The real interceptor refuses a connection the run context does not list, so the call landing shows the
    // run context was signed with the record read again.
    expect(portOf(await runTask(deps, stepTask(x, 'booking'), signal()))).toBe(DEFAULT_PORT);
    expect(reads()).toBe(2);
    expect(x.gatewayCalls.map((call) => call.name)).toEqual(['tms___getShipment']);
    // What was read again is cached: the next task reads nothing.
    await runTask(deps, stepTask(x, 'validate'), signal());
    expect(reads()).toBe(2);
  });

  it('refuses a target that is still not connected after the one extra read', async () => {
    const x = executorHarness();
    const { deps, reads } = countingReads(x);
    deploy(x, (record) => {
      delete record.connections.tms;
    });
    await runTask(deps, stepTask(x, 'extract'), signal());
    const error = await failure(runTask(deps, stepTask(x, 'booking'), signal()));
    expect(error.name).toBe(STEP_ERRORS.fatal);
    expect(error.message).toMatch(/No connection is deployed for the target "tms"/);
    expect(reads()).toBe(2);
    expect(x.gatewayCalls).toEqual([]);
  });

  it('is read again once when the bundle was promoted after it was cached, then refuses only if still unlisted', async () => {
    const x = executorHarness();
    const listed = { workflow: x.bundle.manifest.workflow, authoredBy: AUTHOR };
    deploy(x, (record) => {
      record.bundles = {};
    });
    const [key = ''] = await runToForeach(x, 'post-fees');
    x.policy.denyChargesAbove = 10_000;
    expect(await runTask(x.deps, itemTask(x, 'post-fees', 0, key), signal())).toEqual({ port: 'denied' });
    const approval = (taskToken: string) =>
      taskInput(x, {
        task: 'approval',
        stepId: 'post-fees',
        statePath: 'steps/post-fees/items/0',
        item: { index: 0, key },
        origin: 'policy_denial',
        stage: 'first',
        taskToken,
      });

    // Never listed: refused after one extra read, and no request leaves.
    const unlisted = countingReads(x);
    const error = await failure(runTask(unlisted.deps, approval('task-token-1'), signal()));
    expect(error.name).toBe(STEP_ERRORS.fatal);
    expect(error.message).toMatch(/does not list the bundle of this run/);
    expect(unlisted.reads()).toBe(1);
    expect(x.approvals).toEqual([]);

    // Promoted meanwhile: the request opens with the author the record names.
    deploy(x, (record) => {
      record.bundles = { [x.bundle.bundleHash]: listed };
    });
    const promoted = countingReads(x);
    await runTask(promoted.deps, approval('task-token-2'), signal());
    expect(promoted.reads()).toBe(1);
    expect(x.approvals.map((request) => request.authoredBy)).toEqual([AUTHOR]);
  });
});
