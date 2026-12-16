import { PlatformError } from '@bosun/contracts';
import type { EvaluationRunner } from '../../ports/aws.ts';

/**
 * The evaluation harness is its own package (`evals/`) and is not deployed as a service the control plane can
 * call (D-037, BL-22). Until it is, starting an evaluation says so instead of recording a result nobody produced;
 * promotion to prod, which requires a passed evaluation, stays closed. The answer gives the command that runs the
 * suite from a workstation, and says that its result is not recorded: nothing on a stage accepts one.
 */
export const unavailableEvaluations: EvaluationRunner = {
  async run(request) {
    throw new PlatformError(
      'conflict',
      'A deployed stage cannot run the evaluation suite yet. Run the evaluation harness from a workstation: ' +
        `\`npm run eval -w @bosun/evals -- --suite ${harnessSuite(request.suite)} --stage <stage>\`. Its result ` +
        'stays in evals/results/ and is not recorded, so prod promotion stays closed (D-037, BL-22).',
    );
  },
};

/**
 * The name of a suite folder under `evals/suites`: lower-case letters and digits, joined by single hyphens. The
 * spec's suite is written by the tenant, or by a model drafting for it, and the command above is meant to be
 * pasted into a shell that holds AWS credentials, so only a value of this form is printed: in anything else, a
 * quote or a `$(…)` would be run by the shell, and a path would point the harness at files other than the
 * repository's suites.
 */
const SUITE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * The harness's `--suite` takes the name of a suite under `evals/suites`, where a spec's suite path points. Any
 * other value is shown as the placeholder `<suite>`, like `<stage>`, for whoever runs the command to fill in.
 */
function harnessSuite(specSuite: string): string {
  const name = /^evals\/suites\/([^/]+)\/?$/.exec(specSuite)?.[1] ?? specSuite;
  return SUITE_NAME.test(name) ? name : '<suite>';
}
