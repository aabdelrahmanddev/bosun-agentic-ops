import { createInterface } from 'node:readline/promises';
import { main } from '../../../scripts/lib/common.ts';
import { parseDemoArguments } from '../lib/args.ts';
import { resolveDemoEnvironment } from '../lib/aws.ts';
import { type StageNumber, stageInfo } from '../lib/timing.ts';
import { runDemo } from '../runner.ts';

/**
 * `npm run demo -w @bosun/demo` (`make demo`): the eight stages of the script against the deployed stage
 * `BOSUN_STAGE`, on real models, through the platform's API. Exit 0 when every stage passed or degraded as the
 * script allows, 1 when a stage failed, 2 for a usage problem (no credentials, wrong flag).
 */

async function waitForEnter(next: StageNumber): Promise<void> {
  // Without a terminal (a CI log, a pipe) there is nobody to press Enter.
  if (!process.stdin.isTTY) return;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await prompt.question(`\nPress Enter for stage ${next}, ${stageInfo(next).name}. `);
  } finally {
    prompt.close();
  }
}

main(async () => {
  const args = parseDemoArguments(process.argv.slice(2));
  // The owner's e-mail tags what the demo creates (the webhook's secret), as `make deploy` tags the stacks.
  const environment = await resolveDemoEnvironment({ ownerEmailRequired: true });
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  const outcome = await runDemo({
    environment,
    args,
    signal: controller.signal,
    ...(args.pause ? { beforeStage: waitForEnter } : {}),
  });
  return outcome.failed ? 1 : 0;
});
