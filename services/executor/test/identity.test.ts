import { STEP_ERRORS, triggerObjectKey } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import { OTHER_TENANT, RUN_ID, TENANT } from '../../interceptor/test/support/fixtures.ts';
import { runTask } from '../src/dispatch.ts';
import {
  executorHarness,
  failure,
  STATE_MACHINE_ARN,
  signal,
  stepTask,
  taskInput,
} from './support/harness.ts';

const OTHER_MACHINE =
  'arn:aws:states:eu-central-1:111122223333:stateMachine:bosun-dev-northwind-test-manifest-discrepancy';

describe('the tenant comes from the invoking state machine, never from the task input', () => {
  it('runs for the tenant tagged on the state machine, and signs the run context for it', async () => {
    const x = executorHarness();
    await runTask(x.deps, stepTask(x, 'extract'), signal());
    await runTask(x.deps, stepTask(x, 'booking'), signal());
    expect(new Set(x.scopesOpened)).toEqual(new Set([TENANT]));
    // The interceptor of this tenant accepted the context: the read reached the target.
    expect(x.tms.calls.map((call) => call.name)).toEqual(['tms___getShipment']);
  });

  it('refuses a task input that carries a tenant of its own, before opening any tenant data', async () => {
    const x = executorHarness();
    const forged = { ...stepTask(x, 'booking'), tenantId: OTHER_TENANT, environment: 'prod' };
    const error = await failure(runTask(x.deps, forged, signal()));
    expect(error.name).toBe(STEP_ERRORS.fatal);
    expect(x.scopesOpened).toEqual([]);
  });

  it('refuses a trigger reference into another tenant’s slice', async () => {
    const x = executorHarness();
    const forged = stepTask(x, 'booking', {
      run: {
        initiator: 'user-ops',
        triggerRef: triggerObjectKey(OTHER_TENANT, 'test', RUN_ID),
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        startedAt: '2026-12-13T10:00:00.000Z',
      },
    });
    const error = await failure(runTask(x.deps, forged, signal()));
    expect(error.name).toBe(STEP_ERRORS.fatal);
    expect(x.gatewayCalls).toHaveLength(0);
    expect(x.events).toHaveLength(0);
  });

  it('a state machine tagged with another tenant only ever opens that tenant’s data', async () => {
    const x = executorHarness({
      tags: { [STATE_MACHINE_ARN]: { 'bosun:tenant': OTHER_TENANT, 'bosun:environment': 'test' } },
    });
    const error = await failure(runTask(x.deps, stepTask(x, 'booking'), signal()));
    expect(error.name).toBe(STEP_ERRORS.fatal);
    expect(x.scopesOpened).toEqual([OTHER_TENANT]);
    // This tenant's run state was not touched: no sequence taken, no marker, no record.
    expect(x.steps.sequence).toBe(0);
    expect(x.steps.markers.size).toBe(0);
    expect(x.gatewayCalls).toHaveLength(0);
  });

  it('another tenant’s state machine cannot run this tenant’s bundle', async () => {
    const x = executorHarness({
      tags: { [OTHER_MACHINE]: { 'bosun:tenant': OTHER_TENANT, 'bosun:environment': 'test' } },
    });
    const error = await failure(
      runTask(x.deps, { ...stepTask(x, 'booking'), stateMachineArn: OTHER_MACHINE }, signal()),
    );
    expect(error.name).toBe(STEP_ERRORS.fatal);
    expect(x.scopesOpened).toEqual([OTHER_TENANT]);
    expect(x.gatewayCalls).toHaveLength(0);
  });

  it('refuses a task without the state machine, one of another environment, and one of another workflow', async () => {
    const x = executorHarness({
      tags: {
        [STATE_MACHINE_ARN]: { 'bosun:tenant': TENANT, 'bosun:environment': 'prod' },
        'arn:aws:states:eu-central-1:111122223333:stateMachine:bosun-dev-hanse-test-other-flow': {
          'bosun:tenant': TENANT,
          'bosun:environment': 'test',
        },
      },
    });
    const { stateMachineArn: _dropped, ...withoutMachine } = stepTask(x, 'booking');
    const missing = await failure(runTask(x.deps, withoutMachine, signal()));
    expect(missing.name).toBe(STEP_ERRORS.fatal);
    const otherEnvironment = await failure(runTask(x.deps, stepTask(x, 'booking'), signal()));
    expect(otherEnvironment.name).toBe(STEP_ERRORS.fatal);
    expect(x.scopesOpened).toEqual([]);

    const otherWorkflow = await failure(
      runTask(
        x.deps,
        taskInput(x, {
          ...stepTask(x, 'booking'),
          stateMachineArn:
            'arn:aws:states:eu-central-1:111122223333:stateMachine:bosun-dev-hanse-test-other-flow',
        }),
        signal(),
      ),
    );
    expect(otherWorkflow.name).toBe(STEP_ERRORS.fatal);
    expect(x.gatewayCalls).toHaveLength(0);
  });

  it('accepts the ARN of a version of the state machine, which runs are started on', async () => {
    const x = executorHarness();
    await runTask(x.deps, stepTask(x, 'extract', { stateMachineArn: `${STATE_MACHINE_ARN}:3` }), signal());
    expect(x.scopesOpened).toEqual([TENANT]);
  });
});
