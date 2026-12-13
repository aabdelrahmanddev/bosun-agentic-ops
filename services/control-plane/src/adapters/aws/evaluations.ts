import { PlatformError } from '@bosun/contracts';
import type { EvaluationRunner } from '../../ports/aws.ts';

/**
 * The evaluation harness is its own package (`evals/`) and is not deployed as a service the control plane can
 * call. Until it is, starting an evaluation says so instead of recording a result nobody produced; promotion to
 * prod, which requires a passed evaluation, stays closed.
 */
export const unavailableEvaluations: EvaluationRunner = {
  async run() {
    throw new PlatformError(
      'conflict',
      'The evaluation harness is not deployed for this stage; run `evals` and record its result.',
    );
  },
};
