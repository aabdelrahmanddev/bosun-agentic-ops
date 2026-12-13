import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { GetPublicKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { DeleteObjectsCommand, PutObjectCommand, paginateListObjectsV2, S3Client } from '@aws-sdk/client-s3';
import { DescribeSecretCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { kmsAliases } from '@bosun/contracts';
import { z } from 'zod';
import { DEPLOY_INPUT_CONTEXT_KEYS, type SandboxConnection } from '../infra/lib/config.ts';
import {
  buildProjectName,
  DEFAULT_SOURCE_KEY,
  DOCKERFILES,
  ecrRepositoryName,
  slackTokenSecretName,
  stackId,
  stackOrder,
} from '../infra/lib/names.ts';
import {
  Arguments,
  confirmByTyping,
  errorName,
  INFRA_DIR,
  main,
  REPO_ROOT,
  run,
  runOrThrow,
  sleep,
  step,
  table,
  UsageError,
} from './lib/common.ts';
import {
  ACCOUNT_ROLES,
  type AccountRole,
  awsCli,
  awsCliOrAbsent,
  cdk,
  configOf,
  describeStack,
  output,
  requireOutputs,
  resolveTarget,
  roleOfStack,
  type Target,
} from './lib/target.ts';

/**
 * `make deploy`: brings one stage up, or up to date.
 *
 * Order: Guardrails (the budget, before anything can cost money), Build, the two images through CodeBuild,
 * Cell, Web (stack, then the built app), Pool, Sandbox, one stack per tenant, the migrations, the outputs.
 * The sandbox comes before the tenants because a tenant's `tms` gateway target needs its address.
 *
 * Every step is idempotent: a stack without changes is left alone, images are tagged with the hash of the
 * source and built once per hash, the web upload is a sync, migrations record what they applied. A run that
 * stopped can therefore simply be started again, or continued with `--from <step>`.
 *
 * It refuses a placeholder account, a missing owner address, credentials of another account, and an
 * account that is not bootstrapped for the CDK. It never prints a secret: outputs are names, ids and ARNs.
 *
 * Options: `--stage dev|demo` (default BOSUN_STAGE, then dev), `--yes` (no question), `--from <step>`.
 * Environment: BOSUN_OWNER_EMAIL (required), BOSUN_ACCOUNT_CELL / _POOL / _SANDBOX and BOSUN_PROFILE_CELL /
 * _POOL / _SANDBOX (optional), BOSUN_MAIL_FROM (a verified SES identity; without it no `mail` target),
 * BOSUN_REGISTRY_MIGRATE_COMMAND (a JSON array; see `migrateRegistry`).
 */

const STEPS = [
  'guardrails',
  'build',
  'images',
  'cell',
  'web',
  'pool',
  'sandbox',
  'tenants',
  'migrations',
] as const;
type Step = (typeof STEPS)[number];

const IMAGES = Object.keys(DOCKERFILES) as (keyof typeof DOCKERFILES)[];
type Image = (typeof IMAGES)[number];

/** Notes for the summary at the end: what the operator still has to do or to know. */
const notes: string[] = [];

async function deploy(
  target: Target,
  stack: string,
  context: Readonly<Record<string, string>>,
): Promise<void> {
  step(`cdk deploy ${stack}`);
  const code = await cdk(target, roleOfStack(stack), 'deploy', stack, context);
  if (code !== 0) {
    throw new UsageError(
      `Deploying ${stack} failed (exit ${code}). Fix the cause above and run this again.`,
      1,
    );
  }
}

// --- Preflight -------------------------------------------------------------------------------------------

async function preflight(target: Target): Promise<void> {
  const missing = IMAGES.filter((image) => !existsSync(`${REPO_ROOT}/${DOCKERFILES[image]}`));
  if (missing.length > 0) {
    throw new UsageError(
      `No Dockerfile for ${missing.join(' and ')}: expected ${missing.map((image) => DOCKERFILES[image]).join(', ')}. Without the images the control plane and the agent hosts cannot start, so nothing was deployed.`,
      1,
    );
  }
  for (const program of ['aws', 'zip', 'git']) {
    const answers = await run(program, program === 'zip' ? ['-v'] : ['--version']).catch(() => undefined);
    if (answers === undefined || answers.code !== 0) {
      throw new UsageError(`The program "${program}" is needed and was not found. Run make doctor.`, 1);
    }
  }
  const checked = new Set<string>();
  for (const role of ACCOUNT_ROLES) {
    const account = target.loaded.config.accounts[role];
    if (checked.has(account)) continue;
    checked.add(account);
    if ((await describeStack(target, role, 'CDKToolkit')) === undefined) {
      throw new UsageError(
        `Account ${account} is not bootstrapped for the CDK in ${target.region}. This script does not do that for you. Run once: (cd infra && npx cdk bootstrap aws://${account}/${target.region})`,
        1,
      );
    }
  }
}

// --- Images (D-016) --------------------------------------------------------------------------------------

/** Folders that no image is built from. Leaving them out keeps a documentation change from rebuilding images. */
const NOT_IN_IMAGES = ['docs/', 'demo/architecture/', '.claude/', 'infra/cdk.out/'];

/** The files of the source archive: what git tracks or would track, so nothing ignored and no secret file. */
async function sourceFiles(): Promise<string[]> {
  const listed = await runOrThrow('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  return listed.stdout
    .split('\0')
    .filter((path) => path !== '' && !NOT_IN_IMAGES.some((prefix) => path.startsWith(prefix)))
    .filter((path) => {
      const absolute = `${REPO_ROOT}/${path}`;
      return existsSync(absolute) && lstatSync(absolute).isFile();
    })
    .sort();
}

/** The image tag: a hash over the path and the content of every source file. */
function sourceTag(files: readonly string[]): string {
  const hash = createHash('sha256');
  for (const path of files) {
    hash.update(path);
    hash.update('\0');
    hash.update(
      createHash('sha256')
        .update(readFileSync(`${REPO_ROOT}/${path}`))
        .digest(),
    );
  }
  return `src-${hash.digest('hex').slice(0, 24)}`;
}

const DigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);

async function digestOfTag(target: Target, image: Image, tag: string): Promise<string | undefined> {
  const found = await awsCliOrAbsent(
    target,
    'cell',
    [
      'ecr',
      'describe-images',
      '--repository-name',
      ecrRepositoryName(target.stage, image),
      '--image-ids',
      `imageTag=${tag}`,
    ],
    'ImageNotFoundException',
  );
  if (found === undefined) return undefined;
  const parsed = z.object({ imageDetails: z.array(z.object({ imageDigest: DigestSchema })) }).parse(found);
  return parsed.imageDetails[0]?.imageDigest;
}

async function newestDigest(target: Target, image: Image): Promise<string> {
  const found = await awsCliOrAbsent(
    target,
    'cell',
    [
      'ecr',
      'describe-images',
      '--repository-name',
      ecrRepositoryName(target.stage, image),
      '--query',
      'sort_by(imageDetails,&imagePushedAt)[-1].imageDigest',
    ],
    'RepositoryNotFoundException',
  );
  const digest = DigestSchema.safeParse(found);
  if (!digest.success) {
    throw new UsageError(
      `No image of ${image} has been built yet. Run without --from so that the images step runs.`,
      1,
    );
  }
  return digest.data;
}

const BuildSchema = z.object({
  id: z.string(),
  buildStatus: z.string(),
  currentPhase: z.string().optional(),
  logs: z.object({ deepLink: z.string().optional() }).optional(),
  environment: z
    .object({ environmentVariables: z.array(z.object({ name: z.string(), value: z.string() })).optional() })
    .optional(),
});
type Build = z.infer<typeof BuildSchema>;

async function buildsById(target: Target, ids: readonly string[]): Promise<Build[]> {
  if (ids.length === 0) return [];
  const response = await awsCli(target, 'cell', ['codebuild', 'batch-get-builds', '--ids', ...ids]);
  return z.object({ builds: z.array(BuildSchema) }).parse(response).builds;
}

/** A build of this tag that an earlier, interrupted run started and that is still going. */
async function runningBuild(target: Target, project: string, tag: string): Promise<string | undefined> {
  const listed = await awsCli(target, 'cell', [
    'codebuild',
    'list-builds-for-project',
    '--project-name',
    project,
    '--sort-order',
    'DESCENDING',
    '--max-items',
    '5',
  ]);
  const ids = z.object({ ids: z.array(z.string()).optional() }).parse(listed).ids ?? [];
  const builds = await buildsById(target, ids);
  return builds.find(
    (build) =>
      build.buildStatus === 'IN_PROGRESS' &&
      build.environment?.environmentVariables?.some(
        (variable) => variable.name === 'IMAGE_TAG' && variable.value === tag,
      ),
  )?.id;
}

async function waitForBuild(target: Target, id: string): Promise<void> {
  const deadline = Date.now() + 45 * 60_000;
  let phase = '';
  while (Date.now() < deadline) {
    const [build] = await buildsById(target, [id]);
    if (build === undefined) throw new Error(`CodeBuild does not know the build ${id}.`);
    if (build.currentPhase !== undefined && build.currentPhase !== phase) {
      phase = build.currentPhase;
      console.log(`  build phase: ${phase}`);
    }
    if (build.buildStatus === 'SUCCEEDED') return;
    if (build.buildStatus !== 'IN_PROGRESS') {
      throw new UsageError(
        `The image build ended with ${build.buildStatus}. Its log: ${build.logs?.deepLink ?? `log group /bosun/${target.stage}/image-build`}`,
        1,
      );
    }
    await sleep(15_000);
  }
  throw new UsageError(`The image build ${id} did not finish in 45 minutes. It is still running.`, 1);
}

/**
 * Returns the digest of each image. With `build`, images of the current source are built first unless
 * their tag exists; without it, the newest image of each repository is used.
 */
async function images(target: Target, build: boolean): Promise<Record<Image, string>> {
  if (!build) {
    return {
      'control-plane': await newestDigest(target, 'control-plane'),
      'agent-host': await newestDigest(target, 'agent-host'),
    };
  }
  step('Images');
  const files = await sourceFiles();
  const tag = sourceTag(files);
  const existing = await Promise.all(IMAGES.map((image) => digestOfTag(target, image, tag)));
  if (existing.every((digest) => digest !== undefined)) {
    console.log(`  both images of ${tag} exist, nothing to build`);
  } else {
    const project = buildProjectName(target.stage);
    let id = await runningBuild(target, project, tag);
    if (id === undefined) {
      const outputs = await requireOutputs(target, 'cell', stackId(target.stage, 'Build'));
      const directory = `${INFRA_DIR}/cdk.out/deploy`;
      const archive = `${directory}/source-${tag}.zip`;
      mkdirSync(directory, { recursive: true });
      rmSync(archive, { force: true });
      await runOrThrow('zip', ['-q', '-X', archive, '-@'], { input: `${files.join('\n')}\n` });
      console.log(`  ${files.length} files in the source archive`);

      const s3 = new S3Client(configOf(target, 'cell'));
      let version: string | undefined;
      try {
        const put = await s3.send(
          new PutObjectCommand({
            Bucket: output(outputs, 'SourceBucketName', 'Build'),
            Key: DEFAULT_SOURCE_KEY,
            Body: readFileSync(archive),
          }),
        );
        version = put.VersionId;
      } finally {
        s3.destroy();
      }
      if (version === undefined) throw new Error('The source bucket returned no version id.');

      const started = await awsCli(target, 'cell', [
        'codebuild',
        'start-build',
        '--project-name',
        project,
        '--source-version',
        version,
        '--environment-variables-override',
        `name=IMAGE_TAG,value=${tag},type=PLAINTEXT`,
      ]);
      id = z.object({ build: z.object({ id: z.string() }) }).parse(started).build.id;
      console.log(`  started build ${id}`);
    } else {
      console.log(`  waiting for the running build ${id}`);
    }
    await waitForBuild(target, id);
  }
  const digests = {} as Record<Image, string>;
  for (const image of IMAGES) {
    const digest = await digestOfTag(target, image, tag);
    if (digest === undefined) throw new Error(`The build succeeded and ${image}:${tag} is not in ECR.`);
    digests[image] = digest;
    console.log(`  ${image}@${digest}`);
  }
  return digests;
}

// --- Web app ---------------------------------------------------------------------------------------------

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json',
  map: 'application/json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  ico: 'image/x-icon',
  woff2: 'font/woff2',
  woff: 'font/woff',
  txt: 'text/plain; charset=utf-8',
  webmanifest: 'application/manifest+json',
};

function filesUnder(directory: string, prefix = ''): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? filesUnder(`${directory}/${entry.name}`, `${prefix}${entry.name}/`)
      : entry.isFile()
        ? [`${prefix}${entry.name}`]
        : [],
  );
}

/** Builds `web/`, writes the stage's `/config.json`, and makes the bucket equal to the build output. */
async function publishWeb(target: Target): Promise<string> {
  const stage = target.stage;
  const web = await requireOutputs(target, 'cell', stackId(stage, 'Web'));
  const cell = await requireOutputs(target, 'cell', stackId(stage, 'Cell'));
  const origin = output(web, 'WebOrigin', 'Web');

  step('Web app: build and upload');
  await runOrThrow('npm', ['run', 'build', '-w', '@bosun/web'], { inherit: true });
  const dist = `${REPO_ROOT}/web/dist`;
  const files = filesUnder(dist);
  if (!files.includes('index.html')) throw new Error('The web build produced no index.html.');

  const clientId = output(cell, 'WebClientId', 'Cell');
  const signOut = new URL(`https://${output(cell, 'UserPoolDomain', 'Cell')}/logout`);
  signOut.searchParams.set('client_id', clientId);
  signOut.searchParams.set('logout_uri', `${origin}/`);
  // The shape is `RuntimeConfigSchema` in `web/src/auth/config.ts`. Nothing in it is a secret.
  const runtimeConfig = {
    stage,
    apiBaseUrl: origin,
    oidc: {
      authority: `https://cognito-idp.${target.region}.amazonaws.com/${output(cell, 'UserPoolId', 'Cell')}`,
      clientId,
      signOutUrl: signOut.toString(),
    },
  };

  const bucket = output(web, 'WebBucketName', 'Web');
  const s3 = new S3Client(configOf(target, 'cell'));
  try {
    const put = (key: string, body: Buffer | string) => {
      const extension = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
      return s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: CONTENT_TYPES[extension] ?? 'application/octet-stream',
          // Vite names the files under assets/ after their content; everything else is looked up each time.
          CacheControl: key.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        }),
      );
    };
    // The entry page last, so that it never points at a file that is not there yet.
    for (const key of files.filter((file) => file !== 'index.html' && file !== 'config.json')) {
      await put(key, readFileSync(`${dist}/${key}`));
    }
    await put('config.json', `${JSON.stringify(runtimeConfig, null, 2)}\n`);
    await put('index.html', readFileSync(`${dist}/index.html`));

    const keep = new Set([...files, 'config.json']);
    const stale: string[] = [];
    for await (const page of paginateListObjectsV2({ client: s3 }, { Bucket: bucket })) {
      for (const item of page.Contents ?? []) {
        if (item.Key !== undefined && !keep.has(item.Key)) stale.push(item.Key);
      }
    }
    for (let index = 0; index < stale.length; index += 1000) {
      await s3.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: stale.slice(index, index + 1000).map((Key) => ({ Key })), Quiet: true },
        }),
      );
    }
    console.log(`  ${files.length + 1} files uploaded, ${stale.length} old files removed`);
  } finally {
    s3.destroy();
  }

  await awsCli(target, 'cell', [
    'cloudfront',
    'create-invalidation',
    '--distribution-id',
    output(web, 'DistributionId', 'Web'),
    '--paths',
    '/*',
  ]);
  return origin;
}

// --- Inputs of the tenant stacks -------------------------------------------------------------------------

async function publicKey(target: Target, alias: string): Promise<string> {
  const kms = new KMSClient(configOf(target, 'cell'));
  try {
    const response = await kms.send(new GetPublicKeyCommand({ KeyId: alias }));
    if (response.PublicKey === undefined) throw new Error(`KMS returned no public key for ${alias}.`);
    return Buffer.from(response.PublicKey).toString('base64');
  } finally {
    kms.destroy();
  }
}

/** The tenants whose Slack bot token the owner has stored. Only they get a `slack` gateway target. */
async function tenantsWithSlack(target: Target): Promise<string[]> {
  const secrets = new SecretsManagerClient(configOf(target, 'pool'));
  const found: string[] = [];
  try {
    for (const tenant of target.loaded.config.tenants) {
      try {
        await secrets.send(
          new DescribeSecretCommand({ SecretId: slackTokenSecretName(target.stage, tenant.id) }),
        );
        found.push(tenant.id);
      } catch (error) {
        if (errorName(error) !== 'ResourceNotFoundException') throw error;
      }
    }
  } finally {
    secrets.destroy();
  }
  return found;
}

/** What a tenant stack in another account than the sandbox needs to know about it, from the stack's outputs. */
async function sandboxConnection(target: Target): Promise<SandboxConnection> {
  const outputs = await requireOutputs(target, 'sandbox', stackId(target.stage, 'Sandbox'));
  const datasets = [...new Set(Object.values(target.loaded.settings.tmsDatasetByTenant))];
  return {
    apiUrl: output(outputs, 'ApiUrl', 'Sandbox'),
    discoveryUrl: output(outputs, 'DiscoveryUrl', 'Sandbox'),
    clientIds: Object.fromEntries(
      datasets.map((dataset) => [dataset, output(outputs, `ClientId-${dataset}`, 'Sandbox')]),
    ),
    clientSecretArns: Object.fromEntries(
      datasets.map((dataset) => [dataset, output(outputs, `ClientSecretArn-${dataset}`, 'Sandbox')]),
    ),
  };
}

// --- Migrations ------------------------------------------------------------------------------------------

async function migrateSandbox(target: Target): Promise<void> {
  step('Sandbox TMS: migrations and seed');
  const outputs = await requireOutputs(target, 'sandbox', stackId(target.stage, 'Sandbox'));
  const profile = target.profiles.sandbox;
  const env = {
    TMS_DB_CLUSTER_ARN: output(outputs, 'DatabaseClusterArn', 'Sandbox'),
    TMS_DB_SECRET_ARN: output(outputs, 'DatabaseSecretArn', 'Sandbox'),
    TMS_DB_NAME: output(outputs, 'DatabaseName', 'Sandbox'),
    AWS_REGION: target.region,
    ...(profile === undefined ? {} : { AWS_PROFILE: profile }),
  };
  for (const script of ['migrate', 'seed']) {
    // A cluster that scales to zero is paused when idle, and the first call only wakes it up.
    let code = 1;
    for (let attempt = 1; attempt <= 4 && code !== 0; attempt += 1) {
      if (attempt > 1) {
        console.log(`  ${script}: attempt ${attempt}, the database may still be resuming`);
        await sleep(20_000);
      }
      code = (await run('npm', ['run', script, '-w', '@bosun/sandbox-tms'], { env, inherit: true })).code;
    }
    if (code !== 0) throw new UsageError(`The sandbox "${script}" did not succeed. Run this again.`, 1);
  }
}

/**
 * The registry has no public address and no Data API, so its migrations run where the control plane runs:
 * as one Fargate task of the control plane's task definition with another command.
 *
 * The command is not known to `infra/`: the control plane decides how it migrates. Set
 * BOSUN_REGISTRY_MIGRATE_COMMAND to a JSON array, for example ["node","dist/migrate.js"]. Without it this
 * step does nothing and says so, which is right only if the control plane migrates when it starts.
 */
async function migrateRegistry(target: Target): Promise<void> {
  step('Registry: migrations');
  const raw = process.env.BOSUN_REGISTRY_MIGRATE_COMMAND?.trim();
  if (raw === undefined || raw === '') {
    const note =
      'Registry migrations were NOT run by this script: BOSUN_REGISTRY_MIGRATE_COMMAND is not set. That is correct only if the control plane applies its migrations when it starts.';
    console.log(`  ${note}`);
    notes.push(note);
    return;
  }
  let command: string[];
  try {
    command = z.array(z.string().min(1)).min(1).parse(JSON.parse(raw));
  } catch {
    throw new UsageError('BOSUN_REGISTRY_MIGRATE_COMMAND must be a JSON array of strings.', 2);
  }
  const cell = await requireOutputs(target, 'cell', stackId(target.stage, 'Cell'));
  const cluster = output(cell, 'ClusterName', 'Cell');
  const started = await awsCli(target, 'cell', [
    'ecs',
    'run-task',
    '--cluster',
    cluster,
    '--task-definition',
    output(cell, 'TaskDefinitionArn', 'Cell'),
    '--launch-type',
    'FARGATE',
    '--count',
    '1',
    '--started-by',
    'bosun-deploy',
    '--network-configuration',
    `awsvpcConfiguration={subnets=[${output(cell, 'ServiceSubnetIds', 'Cell')}],securityGroups=[${output(cell, 'ServiceSecurityGroupId', 'Cell')}],assignPublicIp=ENABLED}`,
    '--overrides',
    JSON.stringify({ containerOverrides: [{ name: 'control-plane', command }] }),
  ]);
  const TaskSchema = z.object({
    taskArn: z.string(),
    lastStatus: z.string().optional(),
    stoppedReason: z.string().optional(),
    containers: z.array(z.object({ exitCode: z.number().optional() })).optional(),
  });
  const launched = z
    .object({
      tasks: z.array(TaskSchema),
      failures: z.array(z.object({ reason: z.string().optional() })).optional(),
    })
    .parse(started);
  const task = launched.tasks[0];
  if (task === undefined) {
    throw new UsageError(
      `The migration task did not start: ${launched.failures?.[0]?.reason ?? 'no reason given'}`,
      1,
    );
  }
  const deadline = Date.now() + 15 * 60_000;
  while (Date.now() < deadline) {
    await sleep(10_000);
    const described = await awsCli(target, 'cell', [
      'ecs',
      'describe-tasks',
      '--cluster',
      cluster,
      '--tasks',
      task.taskArn,
    ]);
    const current = z.object({ tasks: z.array(TaskSchema) }).parse(described).tasks[0];
    if (current?.lastStatus !== 'STOPPED') continue;
    if (current.containers?.[0]?.exitCode === 0) {
      console.log('  registry migrations applied');
      return;
    }
    throw new UsageError(
      `The migration task failed: ${current.stoppedReason ?? 'see its log'} (log group /bosun/${target.stage}/control-plane).`,
      1,
    );
  }
  throw new UsageError('The migration task did not stop within 15 minutes.', 1);
}

// --- Main ------------------------------------------------------------------------------------------------

async function printOutputs(target: Target, stacks: readonly string[]): Promise<void> {
  step('Outputs');
  for (const stack of stacks) {
    const state = await describeStack(target, roleOfStack(stack), stack);
    if (state === undefined) continue;
    console.log(`\n${stack} (${state.status})`);
    console.log(
      table(
        ['Output', 'Value'],
        Object.entries(state.outputs).sort(([a], [b]) => a.localeCompare(b)),
      ),
    );
  }
}

main(async () => {
  const args = new Arguments();
  const stageArgument = args.option('stage');
  const yes = args.flag('yes');
  const from = args.option('from') ?? STEPS[0];
  args.done();
  if (!STEPS.includes(from as Step)) {
    throw new UsageError(`--from must be one of: ${STEPS.join(', ')}`);
  }
  const runs = (name: Step) => STEPS.indexOf(name) >= STEPS.indexOf(from as Step);

  const target = await resolveTarget(stageArgument);
  const { config } = target.loaded;
  const stage = target.stage;
  await preflight(target);

  const accounts = ACCOUNT_ROLES.map((role: AccountRole) => `${role} ${config.accounts[role]}`).join(', ');
  console.log(`Deploy Bosun stage "${stage}" in ${target.region} to: ${accounts}.`);
  console.log(
    `This creates resources that cost money while they exist. Budget alerts go to the owner address at ${config.budget.monthlyUsd} USD a month.`,
  );
  if (!yes && !(await confirmByTyping('Deploy it?', stage))) {
    throw new UsageError('Not confirmed. Nothing was deployed. Use --yes to deploy without the question.', 2);
  }

  const keys = DEPLOY_INPUT_CONTEXT_KEYS;
  const context: Record<string, string> = {};
  const mailFrom = process.env.BOSUN_MAIL_FROM?.trim();
  if (mailFrom !== undefined && mailFrom !== '') context[keys.mailFrom] = mailFrom;

  if (runs('guardrails')) await deploy(target, stackId(stage, 'Guardrails'), context);
  if (runs('build')) await deploy(target, stackId(stage, 'Build'), context);

  const digests = await images(target, runs('images'));
  context[keys.controlPlaneImageDigest] = digests['control-plane'];
  context[keys.agentHostImageDigest] = digests['agent-host'];

  // The user pool's callback address is the web origin, which exists once the Web stack does: on the very
  // first run the cell is deployed, then the web stack, then the cell once more with the origin.
  const existingWeb = await describeStack(target, 'cell', stackId(stage, 'Web'));
  const knownOrigin = existingWeb?.outputs.WebOrigin;
  if (knownOrigin !== undefined) context[keys.webOrigin] = knownOrigin;
  if (runs('cell')) await deploy(target, stackId(stage, 'Cell'), context);
  if (runs('web')) {
    await deploy(target, stackId(stage, 'Web'), context);
    const origin = await publishWeb(target);
    if (context[keys.webOrigin] !== origin) {
      context[keys.webOrigin] = origin;
      await deploy(target, stackId(stage, 'Cell'), context);
    }
  }

  if (runs('pool')) await deploy(target, stackId(stage, 'Pool'), context);
  if (runs('sandbox')) await deploy(target, stackId(stage, 'Sandbox'), context);

  if (runs('tenants')) {
    step('Inputs of the tenant stacks');
    const aliases = kmsAliases(stage);
    context[keys.runContextPublicKey] = await publicKey(target, aliases.runContext);
    context[keys.approvalPublicKey] = await publicKey(target, aliases.approval);
    const slack = await tenantsWithSlack(target);
    if (slack.length > 0) context[keys.slackTenants] = slack.join(',');
    if (config.accounts.sandbox !== config.accounts.pool) {
      context[keys.sandboxConnection] = JSON.stringify(await sandboxConnection(target));
    }
    const withoutSlack = config.tenants.map((tenant) => tenant.id).filter((id) => !slack.includes(id));
    if (withoutSlack.length > 0) {
      notes.push(
        `No "slack" gateway target for ${withoutSlack.join(', ')}. To add one, store the bot token as {"token":"xoxb-..."} in the pool account under the secret name ${withoutSlack.map((id) => slackTokenSecretName(stage, id)).join(' / ')} and run make deploy again.`,
      );
    }
    if (context[keys.mailFrom] === undefined) {
      notes.push(
        'No "mail" gateway target: set BOSUN_MAIL_FROM to an address or domain verified in Amazon SES and run make deploy again.',
      );
    }
    console.log(
      `  slack targets: ${slack.join(', ') || 'none'}; mail target: ${context[keys.mailFrom] === undefined ? 'no' : 'yes'}`,
    );
    for (const tenant of config.tenants) {
      await deploy(target, stackId(stage, `Tenant-${tenant.id}`), context);
    }
  }

  if (runs('migrations')) {
    await migrateSandbox(target);
    await migrateRegistry(target);
  }

  await printOutputs(
    target,
    stackOrder(
      stage,
      config.tenants.map((tenant) => tenant.id),
    ),
  );
  notes.push(
    'AWS sent a confirmation e-mail for the budget and alarm topics to the owner address. Alerts arrive only after the link in it was opened.',
  );
  step('To know');
  for (const note of notes) console.log(`- ${note}`);
  console.log(`\nStage ${stage} is deployed.`);
  return 0;
});
