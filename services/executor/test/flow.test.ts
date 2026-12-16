import { STEP_ERRORS } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import { runTask } from '../src/dispatch.ts';
import { handler } from '../src/handlers/step.ts';
import { executorHarness, failure, itemTask, runToForeach, signal, taskInput } from './support/harness.ts';

const compensate = (x: ReturnType<typeof executorHarness>, stepId: string) =>
  taskInput(x, {
    task: 'compensate',
    stepId,
    statePath: `steps/${stepId}`,
    error: { Error: 'Bosun.Fatal', Cause: 'notify-customer failed' },
  });

describe('foreach and compensation', () => {
  it('a foreach answers stable keys: resolving again gives the same items', async () => {
    const x = executorHarness();
    const first = await runToForeach(x, 'post-fees');
    const again = await runTask(
      x.deps,
      taskInput(x, { task: 'foreach', stepId: 'post-fees', statePath: 'steps/post-fees', attempt: 1 }),
      signal(),
    );
    expect(again).toEqual({ itemKeys: first });
    expect(first.every((key, index) => key.startsWith(`${index}-`))).toBe(true);
  });

  it('refuses an item whose key does not match the stored element', async () => {
    const x = executorHarness();
    await runToForeach(x, 'post-fees');
    const error = await failure(runTask(x.deps, itemTask(x, 'post-fees', 0, '0-0000000000000000'), signal()));
    expect(error.name).toBe(STEP_ERRORS.fatal);
    expect(x.tms.effects).toEqual([]);
  });

  it('compensation runs in reverse order of completion and is itself idempotent', async () => {
    const x = executorHarness();
    const keys = await runToForeach(x, 'post-fees');
    // Item 1 completes before item 0, so it is undone first.
    await runTask(x.deps, itemTask(x, 'post-fees', 1, keys[1] ?? ''), signal());
    await runTask(x.deps, itemTask(x, 'post-fees', 0, keys[0] ?? ''), signal());
    expect(x.tms.effects).toEqual(['charge:chg_1', 'charge:chg_2']);

    expect(await runTask(x.deps, compensate(x, 'post-fees'), signal())).toEqual({ undone: 2 });
    expect(x.tms.effects.slice(2)).toEqual(['void:chg_2', 'void:chg_1']);
    const voids = x.gatewayCalls.filter((call) => call.name === 'tms___voidCharge');
    expect(voids.map((call) => call.headers['x-bosun-idempotency-key'])).toEqual(
      expect.arrayContaining([expect.stringMatching(/^comp:/)]),
    );

    // A retried compensation task replays from the ledger: nothing is voided twice.
    expect(await runTask(x.deps, compensate(x, 'post-fees'), signal())).toEqual({ undone: 2 });
    expect(x.tms.effects).toEqual(['charge:chg_1', 'charge:chg_2', 'void:chg_2', 'void:chg_1']);
    const types = x.events.map((event) => event.type);
    expect(types.filter((type) => type === 'compensation.completed')).toHaveLength(4);
  });

  it('skips a write that never committed, and has nothing to undo for a step without writes', async () => {
    const x = executorHarness();
    const keys = await runToForeach(x, 'post-fees');
    await runTask(x.deps, itemTask(x, 'post-fees', 0, keys[0] ?? ''), signal());
    x.tms.dropNextResponse = 'as_error_result';
    await failure(runTask(x.deps, itemTask(x, 'post-fees', 1, keys[1] ?? '', { attempt: 3 }), signal()));
    expect(await runTask(x.deps, compensate(x, 'post-fees'), signal())).toEqual({ undone: 1 });
    expect(x.tms.effects).toEqual(['charge:chg_1', 'charge:chg_2', 'void:chg_1']);
    expect(await runTask(x.deps, compensate(x, 'booking'), signal())).toEqual({ undone: 0 });
  });
});

describe('finish', () => {
  it('closes a failed run with a fixed message and the audit chain, never the recorded cause', async () => {
    const x = executorHarness();
    await runToForeach(x, 'post-fees');
    const answer = await runTask(
      x.deps,
      taskInput(x, {
        task: 'finish',
        outcome: 'failed',
        error: { Error: 'Bosun.PolicyDenied', Cause: '{"amountMinor":99000,"secret":"x"}' },
      }),
      signal(),
    );
    expect(answer).toEqual({ outcome: 'failed' });
    const failed = x.events.at(-1);
    expect(failed?.type).toBe('run.failed');
    expect(JSON.stringify(failed)).not.toContain('secret');
    expect(failed !== undefined && 'error' in failed ? failed.error.code : undefined).toBe('policy_denied');
    expect(x.steps.head?.type).toBe('run.failed');
  });

  it('fails the finish task when the closing event cannot be delivered, so Step Functions retries it', async () => {
    const x = executorHarness();
    const broken = {
      ...x.deps,
      events: {
        put: async () => {
          throw new Error('EventBridge unavailable');
        },
      },
    };
    const error = await failure(
      runTask(broken, taskInput(x, { task: 'finish', outcome: 'completed' }), signal()),
    );
    expect(error.name).toBe(STEP_ERRORS.retryable);
  });
});

describe('the Lambda handler', () => {
  it('fails closed as Bosun.Fatal when the function is not configured', async () => {
    const error = await failure(handler({ task: 'finish' }, { getRemainingTimeInMillis: () => 30_000 }));
    expect(error.name).toBe(STEP_ERRORS.fatal);
  });
});
