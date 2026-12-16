import type { TenantId } from '@bosun/contracts';
import { Annotations, type App, type Stack } from 'aws-cdk-lib';
import type { Node } from 'constructs';
import { z } from 'zod';
import { BuildStack } from './build-stack.ts';
import { CellStack } from './cell-stack.ts';
import {
  DEPLOY_INPUT_CONTEXT_KEYS,
  type DeployInputs,
  type LoadedStage,
  PLACEHOLDER_IMAGE_DIGEST,
  PLACEHOLDER_PUBLIC_KEY,
} from './config.ts';
import { GuardrailsStack } from './guardrails-stack.ts';
import { stackId, stackOrder } from './names.ts';
import { loadPolicyPack, type PolicyPack } from './policy-pack.ts';
import { PoolStack } from './pool-stack.ts';
import { SandboxStack } from './sandbox-stack.ts';
import { applyStageTags } from './shared.ts';
import { TenantStack } from './tenant-stack.ts';
import { WebStack } from './web-stack.ts';

const DigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/, 'expected sha256:<64 hex characters>');
const PublicKeySchema = z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/, 'expected base64');
const SandboxConnectionSchema = z.strictObject({
  apiUrl: z.url(),
  discoveryUrl: z.url(),
  clientIds: z.record(z.string(), z.string().min(1)),
  clientSecretArns: z.record(z.string(), z.string().startsWith('arn:aws:secretsmanager:')),
});

/**
 * Reads the values `scripts/deploy.ts` passes as context (`-c name=value`). Each is validated here: a
 * malformed digest or key must stop synthesis, not reach a template.
 */
export function readDeployInputs(node: Node): DeployInputs {
  const text = (key: string): string | undefined => {
    const value: unknown = node.tryGetContext(key);
    // A value written as JSON in `cdk.json` arrives parsed; one given with `-c` arrives as text.
    if (typeof value === 'object' && value !== null) return JSON.stringify(value);
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
  };
  const parsed = <Output>(key: string, schema: z.ZodType<Output>, transform?: (raw: string) => unknown) => {
    const raw = text(key);
    if (raw === undefined) return undefined;
    const result = schema.safeParse(transform === undefined ? raw : transform(raw));
    if (!result.success) throw new Error(`Context value "${key}" is not valid: ${result.error.message}`);
    return result.data;
  };
  const keys = DEPLOY_INPUT_CONTEXT_KEYS;
  const inputs = {
    controlPlaneImageDigest: parsed(keys.controlPlaneImageDigest, DigestSchema),
    agentHostImageDigest: parsed(keys.agentHostImageDigest, DigestSchema),
    runContextPublicKey: parsed(keys.runContextPublicKey, PublicKeySchema),
    approvalPublicKey: parsed(keys.approvalPublicKey, PublicKeySchema),
    webOrigin: parsed(keys.webOrigin, z.url().startsWith('https://')),
    mailFrom: parsed(keys.mailFrom, z.email()),
    slackTenants: parsed(keys.slackTenants, z.array(z.string().min(1)), (raw) =>
      raw
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item !== ''),
    ),
    sandboxConnection: parsed(keys.sandboxConnection, SandboxConnectionSchema, (raw) => JSON.parse(raw)),
  };
  // Drop the absent ones: `DeployInputs` has optional members, not members that may be undefined.
  return Object.fromEntries(
    Object.entries(inputs).filter(([, value]) => value !== undefined),
  ) as DeployInputs;
}

export { stackOrder };

export interface BosunStacks {
  readonly guardrails: GuardrailsStack;
  readonly build: BuildStack;
  readonly cell: CellStack;
  readonly web: WebStack;
  readonly pool: PoolStack;
  readonly sandbox: SandboxStack;
  readonly tenants: ReadonlyMap<TenantId, TenantStack>;
  /** Every stack, in deployment order. */
  readonly all: readonly Stack[];
}

export interface BuildOptions {
  /** The pack whose baseline and permits each tenant gateway gets. Default: `policies/freight`. */
  readonly pack?: PolicyPack;
}

/**
 * Resource names join the stage, tenant, environment and workflow with "-", and a tenant id may itself
 * contain "-". IAM patterns such as `bosun-dev-hanse-*` are therefore only tenant-exact if no tenant id
 * continues another one after a hyphen (`hanse` and `hanse-eu`). A stage with such a pair does not build.
 */
export function assertUnambiguousTenantIds(tenantIds: readonly string[]): void {
  for (const one of tenantIds) {
    const other = tenantIds.find((candidate) => candidate.startsWith(`${one}-`));
    if (other !== undefined) {
      throw new Error(
        `Tenant ids "${one}" and "${other}" are ambiguous in resource names: one continues the other after a hyphen.`,
      );
    }
  }
}

/**
 * Creates every stack of one stage and wires them by props.
 *
 * Stacks of the cell account and stacks of the pool account never share a CloudFormation reference: a
 * reference cannot cross an account boundary, and `dev` (one account) must not be built differently from
 * `demo` (three). They agree on names instead (`@bosun/contracts`, `names.ts`).
 */
export function buildStacks(
  app: App,
  loaded: LoadedStage,
  inputs: DeployInputs,
  options: BuildOptions = {},
): BosunStacks {
  const { config, settings } = loaded;
  const stage = config.stage;
  assertUnambiguousTenantIds(config.tenants.map((tenant) => tenant.id));
  const stageProps = { config, settings };
  const envOf = (account: string) => ({ account, region: config.region });
  const describe = (text: string) => `Bosun ${stage}: ${text}`;

  const guardrails = new GuardrailsStack(app, stackId(stage, 'Guardrails'), {
    ...stageProps,
    env: envOf(config.accounts.cell),
    description: describe('monthly cost budget and its alerts. Deployed first.'),
  });
  const build = new BuildStack(app, stackId(stage, 'Build'), {
    ...stageProps,
    env: envOf(config.accounts.cell),
    poolAccount: config.accounts.pool,
    description: describe('image repositories and the CodeBuild project that builds both images.'),
  });
  const cell = new CellStack(app, stackId(stage, 'Cell'), {
    ...stageProps,
    env: envOf(config.accounts.cell),
    controlPlaneImageDigest: inputs.controlPlaneImageDigest ?? PLACEHOLDER_IMAGE_DIGEST,
    webOrigin: inputs.webOrigin,
    description: describe('control plane: API, registry, users, signing keys, run events.'),
  });
  const web = new WebStack(app, stackId(stage, 'Web'), {
    ...stageProps,
    env: envOf(config.accounts.cell),
    loadBalancer: cell.loadBalancer,
    userPoolDomainName: cell.userPoolDomainName,
    description: describe('web app and the public entrance of the API.'),
  });
  const pool = new PoolStack(app, stackId(stage, 'Pool'), {
    ...stageProps,
    env: envOf(config.accounts.pool),
    description: describe(
      'pool-account baseline shared by the tenants: executors, ledger, data and audit bucket.',
    ),
  });
  const sandbox = new SandboxStack(app, stackId(stage, 'Sandbox'), {
    ...stageProps,
    env: envOf(config.accounts.sandbox),
    poolAccount: config.accounts.pool,
    description: describe('sandbox transport-management system and its identity provider.'),
  });

  // In one account the tenant stacks take the sandbox's values as references. Across accounts they come
  // from the deploy script as context, read from the sandbox stack's outputs.
  const sameAccount = config.accounts.sandbox === config.accounts.pool;
  const sandboxConnection = sameAccount ? sandbox.connection : inputs.sandboxConnection;
  const pack = options.pack ?? loadPolicyPack();
  const slackTenants = new Set<string>(inputs.slackTenants ?? []);

  const tenants = new Map<TenantId, TenantStack>();
  for (const tenant of config.tenants) {
    const stack = new TenantStack(app, stackId(stage, `Tenant-${tenant.id}`), {
      ...stageProps,
      env: envOf(config.accounts.pool),
      tenantId: tenant.id,
      pool: {
        dataBucket: pool.dataBucket,
        dataKey: pool.dataKey,
        tenantSessionRole: pool.tenantSessionRole,
        interceptorLogGroup: pool.interceptorLogGroup,
        agentHostLogGroup: pool.agentHostLogGroup,
        guardrail: pool.guardrail,
      },
      agentHostImageDigest: inputs.agentHostImageDigest ?? PLACEHOLDER_IMAGE_DIGEST,
      runContextPublicKey: inputs.runContextPublicKey ?? PLACEHOLDER_PUBLIC_KEY,
      approvalPublicKey: inputs.approvalPublicKey ?? PLACEHOLDER_PUBLIC_KEY,
      sandbox: sandboxConnection,
      mailFrom: inputs.mailFrom,
      slack: slackTenants.has(tenant.id),
      pack,
      description: describe(
        `slice of tenant ${tenant.name}: gateways, policy engines, interceptors, agent hosts.`,
      ),
    });
    stack.addStackDependency(pool);
    if (sameAccount) stack.addStackDependency(sandbox);
    tenants.set(tenant.id, stack);
  }

  // The pool's roles name the control plane's task role in their trust policies, and the cell's key, queue
  // and bus name the pool's executor roles. Neither needs the other to exist first (the conditions compare
  // ARNs as strings), so no dependency is declared; the deploy script orders the stacks.
  const all: Stack[] = [guardrails, build, cell, web, pool, sandbox, ...tenants.values()];
  for (const stack of all) applyStageTags(stack, config);

  // A placeholder is good enough to synthesise and wrong to deploy. Each stack that received one for real
  // accounts says so. It is a warning, not an error: an error on one stack stops the synthesis of the whole
  // app, and the earlier stacks have to be deployed before these values exist. The placeholders fail
  // closed if they are deployed anyway: no image has the placeholder digest, and no token verifies against
  // the placeholder key.
  const realAccounts = loaded.synthOnly.length === 0;
  const requireInput = (stack: Stack, present: boolean, name: string) => {
    if (realAccounts && !present) {
      Annotations.of(stack).addWarningV2(
        `bosun:missing-${name}`,
        `Context value "${name}" is missing, so this stack holds a placeholder. Deploy with scripts/deploy.ts, which reads the value from the earlier stacks.`,
      );
    }
  };
  requireInput(
    cell,
    inputs.controlPlaneImageDigest !== undefined,
    DEPLOY_INPUT_CONTEXT_KEYS.controlPlaneImageDigest,
  );
  for (const stack of tenants.values()) {
    requireInput(
      stack,
      inputs.agentHostImageDigest !== undefined,
      DEPLOY_INPUT_CONTEXT_KEYS.agentHostImageDigest,
    );
    requireInput(
      stack,
      inputs.runContextPublicKey !== undefined,
      DEPLOY_INPUT_CONTEXT_KEYS.runContextPublicKey,
    );
    requireInput(stack, inputs.approvalPublicKey !== undefined, DEPLOY_INPUT_CONTEXT_KEYS.approvalPublicKey);
    requireInput(stack, sandboxConnection !== undefined, DEPLOY_INPUT_CONTEXT_KEYS.sandboxConnection);
  }

  return { guardrails, build, cell, web, pool, sandbox, tenants, all };
}
