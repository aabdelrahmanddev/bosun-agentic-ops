import { existsSync } from 'node:fs';
import {
  BedrockAgentCoreControlClient,
  ListAgentRuntimesCommand,
  ListGatewaysCommand,
  ListPolicyEnginesCommand,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { ContextClient, ListAgentContextsCommand } from '@aws-sdk/client-context';
import { loadStage, REGION, resolveStageName } from '../infra/lib/config.ts';
import { DOCKERFILES } from '../infra/lib/names.ts';
import {
  Arguments,
  describeError,
  errorName,
  INFRA_DIR,
  lastLines,
  main,
  programAnswers,
  REPO_ROOT,
  run,
  table,
} from './lib/common.ts';
import {
  ACCOUNT_ROLES,
  type AccountRole,
  type Identity,
  isMissingCredentials,
  NO_CREDENTIALS_MESSAGE,
  profileOf,
  sdkConfig,
  whoAmI,
} from './lib/target.ts';

/**
 * `make doctor`: is this machine and this AWS account ready for `make deploy`?
 *
 * It checks the toolchain, and with credentials the account, the Region, one harmless read per service the
 * platform cannot work without, and access to each pinned model with one real, minimal invocation. Every
 * call reads; the only cost is a few tokens per model.
 *
 * Exit code: 0 ready, 1 a hard failure, 2 no credentials (the toolchain was still checked).
 * It prints account ids and role names. It never prints, reads or stores a credential.
 *
 * Options: `--stage dev|demo` (default: BOSUN_STAGE, then dev), `--markdown` to print the table so that it
 * can be pasted into `docs/ENVIRONMENT.md`.
 */

type Status = 'ok' | 'warn' | 'FAIL' | 'skip';

interface Row {
  readonly area: string;
  readonly check: string;
  readonly status: Status;
  readonly detail: string;
}

const rows: Row[] = [];
const record = (area: string, check: string, status: Status, detail: string) => {
  rows.push({ area, check, status, detail });
};

const CALL_TIMEOUT_MS = 30_000;
const timeout = () => ({ abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS) });

/** What a failed read means, in the words of someone who has to fix it. */
function explain(error: unknown): string {
  const name = errorName(error);
  if (/AccessDenied|NotAuthorized|Forbidden/i.test(name)) {
    return `the caller is not allowed to (${describeError(error)})`;
  }
  if (/UnknownEndpoint|ENOTFOUND|EndpointError/i.test(`${name} ${describeError(error)}`)) {
    return 'no endpoint answers in this Region: the service is not available here';
  }
  if (/TimeoutError|AbortError/.test(name)) return `no answer within ${CALL_TIMEOUT_MS / 1000} s`;
  return describeError(error);
}

async function checkToolchain(): Promise<void> {
  const area = 'toolchain';
  const major = Number(process.versions.node.split('.')[0]);
  record(area, 'Node.js 24 or later', major >= 24 ? 'ok' : 'FAIL', process.versions.node);

  const programs: readonly (readonly [string, string, readonly string[], boolean])[] = [
    ['CDK CLI', 'npx', ['--no-install', 'cdk', '--version'], true],
    ['esbuild (bundles the Lambda functions)', 'npx', ['--no-install', 'esbuild', '--version'], true],
    ['AWS CLI (CodeBuild, ECR, ECS, CloudFront, SSM)', 'aws', ['--version'], true],
    ['zip (source archive for CodeBuild)', 'zip', ['-v'], true],
    ['git (lists the files of the source archive)', 'git', ['--version'], true],
  ];
  for (const [label, command, args, required] of programs) {
    const answer = await programAnswers(command, args);
    const version =
      answer === undefined ? '' : (lastLines(answer.stdout || answer.stderr, 40).split('\n')[0] ?? '');
    record(
      area,
      label,
      answer === undefined ? (required ? 'FAIL' : 'warn') : 'ok',
      answer === undefined ? 'not found' : version.slice(0, 60),
    );
  }

  for (const [image, path] of Object.entries(DOCKERFILES)) {
    const present = existsSync(`${REPO_ROOT}/${path}`);
    record(
      area,
      `Dockerfile of ${image}`,
      present ? 'ok' : 'warn',
      present ? path : `${path} does not exist yet`,
    );
  }
}

async function checkSynth(stage: string): Promise<void> {
  const result = await run('npx', ['--no-install', 'cdk', 'synth', '--quiet', '-c', `stage=${stage}`], {
    cwd: INFRA_DIR,
  });
  record(
    'toolchain',
    'cdk synth with cdk-nag',
    result.code === 0 ? 'ok' : 'FAIL',
    result.code === 0 ? 'every stack synthesises' : lastLines(result.stderr, 1).slice(0, 100),
  );
}

/** `assumed-role/Name/session` becomes `assumed-role/Name`: a session name is often a person's address. */
function principal(identity: Identity): string {
  const resource = identity.arn.split(':').slice(5).join(':');
  return resource.split('/').slice(0, 2).join('/');
}

async function checkAccounts(stage: string): Promise<Map<AccountRole, Identity> | undefined> {
  const area = 'account';
  const identities = new Map<AccountRole, Identity>();
  const byProfile = new Map<string, Identity>();
  for (const role of ACCOUNT_ROLES) {
    const profile = profileOf(role);
    let identity = byProfile.get(profile ?? '');
    if (identity === undefined) {
      try {
        identity = await whoAmI(REGION, profile);
      } catch (error) {
        if (isMissingCredentials(error)) {
          record(area, `credentials for the ${role} account`, 'FAIL', 'none found, or expired');
          return undefined;
        }
        throw error;
      }
      byProfile.set(profile ?? '', identity);
    }
    identities.set(role, identity);
    const variable = `BOSUN_ACCOUNT_${role.toUpperCase()}`;
    const configured = process.env[variable]?.trim();
    if (configured !== undefined && configured !== '' && configured !== identity.account) {
      record(
        area,
        `${role} account`,
        'FAIL',
        `${variable} is ${configured}, the credentials are for ${identity.account}`,
      );
    } else {
      record(area, `${role} account`, 'ok', `${identity.account} as ${principal(identity)}`);
    }
  }

  const env: Record<string, string | undefined> = { ...process.env };
  for (const [role, identity] of identities) {
    const variable = `BOSUN_ACCOUNT_${role.toUpperCase()}`;
    if (env[variable] === undefined || env[variable]?.trim() === '') env[variable] = identity.account;
  }
  const loaded = loadStage(resolveStageName(stage), env);
  record(
    area,
    'stage configuration is deployable',
    loaded.synthOnly.length === 0 ? 'ok' : 'FAIL',
    loaded.synthOnly.length === 0 ? `${stage} in ${REGION}` : loaded.synthOnly.join('; '),
  );
  record(
    area,
    'accounts per role',
    'ok',
    new Set([...identities.values()].map((identity) => identity.account)).size === 1
      ? 'one account for cell, pool and sandbox (D-008)'
      : 'separate accounts',
  );
  return identities;
}

async function checkBootstrap(identities: Map<AccountRole, Identity>): Promise<void> {
  const seen = new Set<string>();
  for (const [role, identity] of identities) {
    if (seen.has(identity.account)) continue;
    seen.add(identity.account);
    const cloudFormation = new CloudFormationClient(sdkConfig(REGION, profileOf(role)));
    try {
      const response = await cloudFormation.send(
        new DescribeStacksCommand({ StackName: 'CDKToolkit' }),
        timeout(),
      );
      record(
        'account',
        `CDK bootstrap in ${identity.account}`,
        'ok',
        response.Stacks?.[0]?.StackStatus ?? 'present',
      );
    } catch (error) {
      const absent = errorName(error) === 'ValidationError';
      record(
        'account',
        `CDK bootstrap in ${identity.account}`,
        absent ? 'warn' : 'FAIL',
        absent
          ? `missing; the owner runs once: npx cdk bootstrap aws://${identity.account}/${REGION}`
          : explain(error),
      );
    } finally {
      cloudFormation.destroy();
    }
  }
}

async function checkServices(): Promise<void> {
  const area = 'service';
  const config = sdkConfig(REGION, profileOf('pool'));

  const agentCore = new BedrockAgentCoreControlClient(config);
  const reads: readonly (readonly [string, () => Promise<unknown>])[] = [
    [
      'AgentCore Gateway (ListGateways)',
      () => agentCore.send(new ListGatewaysCommand({ maxResults: 1 }), timeout()),
    ],
    [
      'Policy in AgentCore (ListPolicyEngines)',
      () => agentCore.send(new ListPolicyEnginesCommand({ maxResults: 1 }), timeout()),
    ],
    [
      'AgentCore Runtime (ListAgentRuntimes)',
      () => agentCore.send(new ListAgentRuntimesCommand({ maxResults: 1 }), timeout()),
    ],
  ];
  for (const [label, read] of reads) {
    try {
      await read();
      record(area, label, 'ok', `answers in ${REGION}`);
    } catch (error) {
      record(area, label, 'FAIL', explain(error));
    }
  }
  agentCore.destroy();

  const context = new ContextClient(config);
  try {
    await context.send(new ListAgentContextsCommand({ maxResults: 1 }), timeout());
    record(area, 'AWS Context (ListAgentContexts)', 'ok', `answers in ${REGION}`);
  } catch (error) {
    record(area, 'AWS Context (ListAgentContexts)', 'FAIL', explain(error));
  } finally {
    context.destroy();
  }

  // No SDK client for the Bedrock control plane is installed, so these two reads go through the AWS CLI.
  const profile = profileOf('pool');
  const cli = (args: readonly string[]) =>
    run('aws', [
      ...args,
      '--region',
      REGION,
      '--output',
      'json',
      '--no-cli-pager',
      ...(profile === undefined ? [] : ['--profile', profile]),
    ]);
  const guardrails = await cli(['bedrock', 'list-guardrails', '--max-results', '1']);
  record(
    area,
    'Bedrock Guardrails (list-guardrails)',
    guardrails.code === 0 ? 'ok' : 'FAIL',
    guardrails.code === 0 ? `answers in ${REGION}` : lastLines(guardrails.stderr, 1).slice(0, 120),
  );
  record(
    area,
    'AWS Greenlight (preview)',
    'skip',
    'not checked: no client for it is installed (docs/BLOCKED.md B-03)',
  );
}

async function checkModels(stage: string): Promise<void> {
  const area = 'model';
  const models = loadStage(resolveStageName(stage), {}).config.models;
  const ids = [
    ...new Set(Object.values(models).flatMap((binding) => [binding.modelId, binding.fallbackModelId])),
  ];
  const profile = profileOf('pool');
  const runtime = new BedrockRuntimeClient(sdkConfig(REGION, profile));

  for (const modelId of ids) {
    const described = await run('aws', [
      'bedrock',
      'get-inference-profile',
      '--inference-profile-identifier',
      modelId,
      '--query',
      'status',
      '--region',
      REGION,
      '--output',
      'text',
      '--no-cli-pager',
      ...(profile === undefined ? [] : ['--profile', profile]),
    ]);
    record(
      area,
      `${modelId}: inference profile`,
      described.code === 0 && described.stdout.trim() === 'ACTIVE' ? 'ok' : 'FAIL',
      described.code === 0 ? described.stdout.trim() : lastLines(described.stderr, 1).slice(0, 120),
    );

    const started = Date.now();
    try {
      const response = await runtime.send(
        new ConverseCommand({
          modelId,
          messages: [{ role: 'user', content: [{ text: 'Reply with the single word: ok' }] }],
          inferenceConfig: { maxTokens: 8 },
        }),
        timeout(),
      );
      const usage = response.usage;
      record(
        area,
        `${modelId}: one invocation`,
        'ok',
        `answered in ${Date.now() - started} ms, ${usage?.inputTokens ?? '?'} tokens in, ${usage?.outputTokens ?? '?'} out`,
      );
    } catch (error) {
      record(area, `${modelId}: one invocation`, 'FAIL', explain(error));
    }
  }
  runtime.destroy();
}

function print(stage: string, markdown: boolean): void {
  const date = new Date().toISOString().slice(0, 10);
  console.log(`Bosun doctor, stage ${stage}, Region ${REGION}, ${date}\n`);
  console.log(
    table(
      ['Area', 'Check', 'Result', 'Detail'],
      rows.map((row) => [row.area, row.check, row.status, row.detail]),
      markdown,
    ),
  );
}

main(async () => {
  const args = new Arguments();
  const stage = resolveStageName(args.option('stage'));
  const markdown = args.flag('markdown');
  args.done();

  await checkToolchain();
  await checkSynth(stage);
  const identities = await checkAccounts(stage);
  if (identities === undefined) {
    print(stage, markdown);
    console.log(`\n${NO_CREDENTIALS_MESSAGE}`);
    console.log('The account, the Region, the services and the models were NOT checked.');
    return 2;
  }
  await checkBootstrap(identities);
  await checkServices();
  await checkModels(stage);

  print(stage, markdown);
  const failures = rows.filter((row) => row.status === 'FAIL').length;
  const warnings = rows.filter((row) => row.status === 'warn').length;
  console.log(
    failures === 0
      ? `\nReady${warnings === 0 ? '' : `, with ${warnings} warning(s) to read`}.`
      : `\n${failures} check(s) failed. Do not deploy before they pass.`,
  );
  return failures === 0 ? 0 : 1;
});
