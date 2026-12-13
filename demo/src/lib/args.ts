import { type TenantId, TenantIdSchema } from '@bosun/contracts';
import { Arguments, UsageError } from '../../../scripts/lib/common.ts';
import { FIRST_STAGE, isStageNumber, LAST_STAGE, type StageNumber } from './timing.ts';

/**
 * Command line of `npm run demo`. `--stage` here is the demo stage to start at (1 to 8); the AWS stage comes
 * from `BOSUN_STAGE`, as for every other command.
 */

/** The tenant whose people, documents and shipment the script is written for. */
export const SCRIPT_TENANT: TenantId = TenantIdSchema.parse('hanse');

export interface DemoArguments {
  readonly fromStage: StageNumber;
  readonly toStage: StageNumber;
  /** Wait for Enter between stages, for a presenter narrating the terminal. */
  readonly pause: boolean;
  readonly tenant: TenantId;
  /** How the live run is started: the signed webhook (the script), or a start by hand through the API. */
  readonly trigger: 'webhook' | 'api';
}

export const DEMO_USAGE = [
  'Usage: npm run demo -w @bosun/demo -- [--stage <1-8>] [--to <1-8>] [--pause] [--tenant hanse] [--trigger webhook|api]',
  '  --stage    the demo stage to start at (default 1)',
  '  --to       the last demo stage to run (default 8)',
  '  --pause    wait for Enter between stages',
  '  --tenant   the tenant the script runs on; only hanse has the script data',
  '  --trigger  start the live run through the signed webhook (default) or by hand through the API',
  'The AWS stage is BOSUN_STAGE (dev or demo, default dev).',
].join('\n');

function stageNumber(value: string | undefined, fallback: StageNumber, option: string): StageNumber {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || !isStageNumber(parsed)) {
    throw new UsageError(
      `${option} must be a whole number from ${FIRST_STAGE} to ${LAST_STAGE}.\n${DEMO_USAGE}`,
    );
  }
  return parsed;
}

export function parseDemoArguments(argv: readonly string[]): DemoArguments {
  const args = new Arguments(argv);
  if (args.flag('help')) throw new UsageError(DEMO_USAGE, 0);
  const fromStage = stageNumber(args.option('stage'), FIRST_STAGE, '--stage');
  const toStage = stageNumber(args.option('to'), LAST_STAGE, '--to');
  const pause = args.flag('pause');
  const tenantText = args.option('tenant') ?? SCRIPT_TENANT;
  const triggerText = args.option('trigger') ?? 'webhook';
  args.done();

  if (toStage < fromStage) throw new UsageError(`--to (${toStage}) is before --stage (${fromStage}).`);
  const tenant = TenantIdSchema.safeParse(tenantText);
  if (!tenant.success || tenant.data !== SCRIPT_TENANT) {
    throw new UsageError(
      `--tenant must be ${SCRIPT_TENANT}: the script's documents, people and shipment are Hanse Freight's.`,
    );
  }
  if (triggerText !== 'webhook' && triggerText !== 'api') {
    throw new UsageError('--trigger must be webhook or api.');
  }
  return { fromStage, toStage, pause, tenant: tenant.data, trigger: triggerText };
}
