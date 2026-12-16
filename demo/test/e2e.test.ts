import { describe, expect, it } from 'vitest';
import { describeError } from '../../scripts/lib/common.ts';
import { SCRIPT_TENANT } from '../src/lib/args.ts';
import { type DemoEnvironment, resolveDemoEnvironment } from '../src/lib/aws.ts';
import { OVERWEIGHT_CONTAINERS } from '../src/lib/script.ts';
import { runDemo } from '../src/runner.ts';
import { pinnedModelIds } from '../src/stages/context.ts';

/**
 * End to end, on real models: stages 4 to 8 of the demo against the deployed stage (`BOSUN_STAGE`, default
 * `dev`), through the same runner code `make demo` uses. It drafts and promotes the workflow, selects the EUR
 * 500 variant, posts the signed manifest, approves as Carla, and checks the outcome from the platform's and
 * the system of record's side. Nothing here is simulated: it costs model tokens and takes about half an hour.
 *
 * Skipped unless `BOSUN_E2E=1` (`make test-e2e`) and AWS credentials for the stage are present; the skipped
 * test's name says what is missing. Only then does it contact AWS.
 */

const NEEDS =
  'BOSUN_E2E=1, AWS credentials for the cell, pool and sandbox accounts, BOSUN_OWNER_EMAIL, a deployed stage and make seed';

async function target(): Promise<{ environment?: DemoEnvironment; reason?: string }> {
  if (process.env.BOSUN_E2E !== '1') return { reason: 'BOSUN_E2E is not 1' };
  try {
    return { environment: await resolveDemoEnvironment({ ownerEmailRequired: true }) };
  } catch (error) {
    return { reason: describeError(error) };
  }
}

const { environment, reason } = await target();
const RUN_TIMEOUT_MS = 60 * 60_000;

describe('demo end to end: stages 4 to 8 on real models (runs only with BOSUN_E2E=1 and a deployed, seeded stage)', () => {
  if (environment === undefined) {
    it.skip(`skipped, needs ${NEEDS} (${reason ?? 'unknown reason'})`, () => {});
    return;
  }

  it(
    'runs the workflow to completion with one proven denial, one approval and one recovered write',
    async () => {
      const outcome = await runDemo({
        environment,
        args: { fromStage: 4, toStage: 8, pause: false, tenant: SCRIPT_TENANT, trigger: 'webhook' },
        signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
      });
      const { state, evidence } = outcome;

      // No stage failed; a stage may be degraded as the script allows (the reference workflow, a late log).
      expect(evidence.stages.map((stage) => [stage.number, stage.outcome === 'failed'])).toEqual([
        [4, false],
        [5, false],
        [6, false],
        [7, false],
        [8, false],
      ]);

      // The run completed.
      expect(state.facts?.terminal).toBe('completed');
      expect(evidence.run?.status).toBe('completed');

      // Exactly two fees allowed, one denied, then approved and posted in the approved lane.
      expect(state.facts?.fees).toEqual({
        allowedWithoutApproval: OVERWEIGHT_CONTAINERS - 1,
        denied: 1,
        allowedAfterApproval: 1,
      });
      expect(state.approval).toBeDefined();

      // The system of record: three charges, and the faulted correction applied exactly once.
      expect(state.sandbox?.postedFees).toBe(OVERWEIGHT_CONTAINERS);
      expect(state.sandbox?.faultedCorrection.entries).toBe(1);
      expect(Object.values(state.sandbox?.correctionsPerContainer ?? {}).every((count) => count === 1)).toBe(
        true,
      );

      // The audit chain verifies.
      expect(state.audit?.verified).toBe(true);

      // Every model id the run reported is one of the stage's pinned ids, and the run did call models.
      const pinned = pinnedModelIds(environment);
      const reported = state.facts?.modelIds ?? [];
      expect(reported.length).toBeGreaterThan(0);
      expect(reported.filter((modelId) => !pinned.has(modelId))).toEqual([]);
    },
    RUN_TIMEOUT_MS,
  );
});
