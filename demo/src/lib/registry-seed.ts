import { z } from 'zod';
import { sleep } from '../../../scripts/lib/common.ts';
import { awsCli, type Target } from '../../../scripts/lib/target.ts';
import type { Addresses } from './aws.ts';

/**
 * Runs the control plane's registry seed once, as a one-off ECS task of the control plane's own task
 * definition, inside the cell's private network (the registry has no public endpoint). The command and the
 * container name are the control plane's; the environment carries the Cognito subjects of the demo users so
 * the seed can give each one its membership. Subject ids are not secrets.
 *
 * This mirrors `migrateRegistry` in `scripts/deploy.ts` (which is not exported); both go through `awsCli`
 * because the ECS client is not a dependency of the repository.
 */

/** The seed entry the control plane builds next to `dist/main.js`. */
export const SEED_COMMAND = ['node', 'dist/seed.mjs'] as const;
const CONTAINER = 'control-plane';
const TASK_DEADLINE_MS = 15 * 60_000;
const POLL_MS = 10_000;

const TaskSchema = z.object({
  taskArn: z.string(),
  lastStatus: z.string().optional(),
  stoppedReason: z.string().optional(),
  containers: z.array(z.object({ name: z.string().optional(), exitCode: z.number().optional() })).optional(),
});
const RunTaskSchema = z.object({
  tasks: z.array(TaskSchema),
  failures: z.array(z.object({ reason: z.string().optional() })).optional(),
});

/** The `--overrides` argument of `ecs run-task`: the seed command and its environment. */
export function seedOverrides(environment: Readonly<Record<string, string>>): string {
  return JSON.stringify({
    containerOverrides: [
      {
        name: CONTAINER,
        command: [...SEED_COMMAND],
        environment: Object.entries(environment)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, value]) => ({ name, value })),
      },
    ],
  });
}

export async function runRegistrySeed(
  target: Target,
  addresses: Addresses,
  environment: Readonly<Record<string, string>>,
): Promise<{ taskArn: string }> {
  const started = RunTaskSchema.parse(
    await awsCli(target, 'cell', [
      'ecs',
      'run-task',
      '--cluster',
      addresses.cluster,
      '--task-definition',
      addresses.taskDefinitionArn,
      '--launch-type',
      'FARGATE',
      '--count',
      '1',
      '--started-by',
      'bosun-demo-seed',
      '--network-configuration',
      `awsvpcConfiguration={subnets=[${addresses.serviceSubnetIds}],securityGroups=[${addresses.serviceSecurityGroupId}],assignPublicIp=ENABLED}`,
      '--overrides',
      seedOverrides(environment),
    ]),
  );
  const task = started.tasks[0];
  if (task === undefined) {
    throw new Error(
      `The registry seed task did not start: ${started.failures?.[0]?.reason ?? 'no reason given'}.`,
    );
  }
  const deadline = Date.now() + TASK_DEADLINE_MS;
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    const described = RunTaskSchema.parse(
      await awsCli(target, 'cell', [
        'ecs',
        'describe-tasks',
        '--cluster',
        addresses.cluster,
        '--tasks',
        task.taskArn,
      ]),
    );
    const current = described.tasks[0];
    if (current?.lastStatus !== 'STOPPED') continue;
    const container =
      current.containers?.find((entry) => entry.name === CONTAINER) ?? current.containers?.[0];
    if (container?.exitCode === 0) return { taskArn: task.taskArn };
    throw new Error(
      `The registry seed task failed (exit ${container?.exitCode ?? 'unknown'}): ${current.stoppedReason ?? 'see its log'} (log group /bosun/${target.stage}/control-plane).`,
    );
  }
  throw new Error(
    `The registry seed task did not stop within ${TASK_DEADLINE_MS / 60_000} minutes: ${task.taskArn}.`,
  );
}
