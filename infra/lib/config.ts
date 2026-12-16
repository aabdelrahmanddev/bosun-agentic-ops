import {
  type Environment,
  type Persona,
  PersonaSchema,
  type StageConfig,
  type StageConfigInput,
  StageConfigSchema,
  type StageName,
  StageNameSchema,
  type TenantId,
} from '@bosun/contracts';

/**
 * The stage configuration: the only place that holds a Region, an account id or a model id.
 *
 * Account ids and the owner's e-mail address are not known to the repository and are never written into it.
 * They come from the environment. Without them the stacks still synthesise, on documented placeholders, and
 * the result is marked `synthOnly`: `scripts/deploy.ts` refuses to deploy a stage that carries the marker.
 */

/** Stands in for an account id when none is given. Only ever valid for `cdk synth`. */
export const PLACEHOLDER_ACCOUNT = '000000000000';
/** Stands in for the owner's address when none is given. `.invalid` is reserved and can never receive mail. */
export const PLACEHOLDER_OWNER_EMAIL = 'owner@bosun.invalid';
/** Stands in for an image digest that CodeBuild has not produced yet. */
export const PLACEHOLDER_IMAGE_DIGEST = `sha256:${'0'.repeat(64)}`;
/**
 * Stands in for a KMS public key that does not exist yet. It is valid base64 and no valid key, so a component
 * that received it by mistake would reject every token: it fails closed.
 */
export const PLACEHOLDER_PUBLIC_KEY = 'c3ludGgtb25seS1wbGFjZWhvbGRlci1ub3QtYS1rZXk=';

export const REGION = 'us-east-1';

/**
 * Model ids, pinned here and nowhere else. Each role's fallback is the other role's model.
 * Evidence: inference-profile ids read on an AWS page on 2026-12-12 (`docs/reference/aws-interfaces.md`);
 * access is not confirmed until `make doctor` has invoked each one in the target account.
 */
const MODELS = {
  extract: {
    modelId: 'us.anthropic.claude-haiku-5-5',
    fallbackModelId: 'us.anthropic.claude-sonnet-5-5',
  },
  agent: {
    modelId: 'us.anthropic.claude-sonnet-5-5',
    fallbackModelId: 'us.anthropic.claude-haiku-5-5',
  },
} as const;

/**
 * What each pinned model costs, in micro-USD per million tokens (the `PriceTable` of `libs/core/src/cost.ts`),
 * kept next to the ids so that a model change cannot leave its price behind. The executor refuses a model call it
 * cannot price, and the evaluation gate cannot pass without a price.
 *
 * Evidence, read 2026-12-13: Anthropic's own API list prices (the Claude API reference, prices cached on
 * 2026-11-03): Sonnet 5.5 USD 2 input, 10 output, 0.10 cache read; Haiku 5.5 USD 0.10 / 0.50 up to 100K prompt
 * tokens and USD 0.50 / 2.50 beyond. UNVERIFIED for Amazon Bedrock: Bedrock is partner-operated and prices Claude
 * separately, and its pricing page could not be read here. The table therefore takes the higher figure wherever
 * there is a choice (Haiku's long-prompt tier, cache writes at 1.25 times input), so a budget check overstates
 * rather than understates; reconcile it against the account's Cost Explorer after the first real runs.
 */
export const MODEL_PRICES = {
  models: {
    'us.anthropic.claude-sonnet-5-5': {
      inputPerMillionTokens: 2_000_000,
      outputPerMillionTokens: 10_000_000,
      cacheReadPerMillionTokens: 100_000,
      cacheWritePerMillionTokens: 2_500_000,
    },
    'us.anthropic.claude-haiku-5-5': {
      inputPerMillionTokens: 500_000,
      outputPerMillionTokens: 2_500_000,
    },
  },
  // Gateway USD 0.005 per 1,000 calls plus Policy USD 0.000025 per authorization (pricing pages read 2026-12-13).
  toolCallMicroUsd: 30,
} as const;

/** Monthly budget in US dollars and its alert thresholds (`SYSTEM_DESIGN.md` §13.2, `docs/DECISIONS.md` D-002). */
const BUDGET = { monthlyUsd: 100, actualAlertPct: [60, 85], forecastAlertPct: [100] };

export type PolicyEngineMode = 'ENFORCE' | 'LOG_ONLY';

/**
 * What `infra/` needs per stage beyond the shared contract: sizes, retention and switches that no service
 * reads. Kept apart from `StageConfig` because that schema is strict and shared with the services.
 */
export interface InfraSettings {
  /**
   * Default Object Lock retention (compliance mode) of the pool account's data and audit bucket, in days.
   * One day in `dev` and `demo` (§13.2) so that a stage can be torn down the day after a session.
   */
  readonly auditRetentionDays: number;
  /** CloudWatch Logs retention in days. Must be a value CloudWatch accepts. */
  readonly logRetentionDays: 7 | 14 | 30 | 90;
  /**
   * False in `dev` and `demo`: databases, tables and buckets are removed with their stack and have no
   * deletion protection, so that `make destroy` leaves nothing that costs money. A production stage sets it.
   */
  readonly retainData: boolean;
  /** Mode of each environment's policy engine at the gateway (§6.6 stage 5: a first activation enforces). */
  readonly policyEngineMode: Readonly<Record<Environment, PolicyEngineMode>>;
  /** How AgentCore treats analyser findings when a pack policy is created. Any finding fails the deployment. */
  readonly policyValidationMode: 'FAIL_ON_ANY_FINDINGS' | 'IGNORE_ALL_FINDINGS';
  readonly registry: {
    /** Aurora capacity units. 0 lets the cluster pause when idle; the first request then waits for a resume. */
    readonly minAcu: number;
    readonly maxAcu: number;
    /** Idle minutes before a cluster with `minAcu` 0 pauses. */
    readonly autoPauseMinutes: number;
  };
  readonly sandboxDb: { readonly minAcu: number; readonly maxAcu: number; readonly autoPauseMinutes: number };
  readonly controlPlane: {
    readonly cpu: 256 | 512 | 1024;
    readonly memoryMiB: 512 | 1024 | 2048;
    readonly desiredCount: number;
  };
  /**
   * The sandbox TMS dataset each tenant's `tms` gateway target reads and writes. A tenant without an entry
   * gets no `tms` target: the sandbox has data for these two tenants only.
   */
  readonly tmsDatasetByTenant: Readonly<Record<string, string>>;
  /** The dataset the sandbox's one admin client is bound to (the fault switch of demo stage 7). */
  readonly tmsAdminDataset: string;
  /** The personas whose IAM roles each tenant slice holds. Context queries are signed with them (§6.7). */
  readonly personas: readonly Persona[];
}

const persona = (name: string): Persona => PersonaSchema.parse(name);

const SETTINGS: Readonly<Record<StageName, InfraSettings>> = {
  dev: {
    auditRetentionDays: 1,
    logRetentionDays: 7,
    retainData: false,
    policyEngineMode: { test: 'ENFORCE', prod: 'ENFORCE' },
    policyValidationMode: 'FAIL_ON_ANY_FINDINGS',
    // Pauses when nobody is working: the build's own stage is idle most of the day.
    registry: { minAcu: 0, maxAcu: 2, autoPauseMinutes: 15 },
    sandboxDb: { minAcu: 0, maxAcu: 1, autoPauseMinutes: 5 },
    controlPlane: { cpu: 256, memoryMiB: 1024, desiredCount: 1 },
    tmsDatasetByTenant: { hanse: 'hanse', northwind: 'northwind' },
    tmsAdminDataset: 'hanse',
    personas: [persona('svc-ocean-import'), persona('ops-restricted')],
  },
  demo: {
    auditRetentionDays: 1,
    logRetentionDays: 14,
    retainData: false,
    policyEngineMode: { test: 'ENFORCE', prod: 'ENFORCE' },
    policyValidationMode: 'FAIL_ON_ANY_FINDINGS',
    // Never pauses: a resume of 15 to 30 seconds in front of an audience is not acceptable.
    registry: { minAcu: 0.5, maxAcu: 2, autoPauseMinutes: 0 },
    sandboxDb: { minAcu: 0.5, maxAcu: 1, autoPauseMinutes: 0 },
    controlPlane: { cpu: 256, memoryMiB: 1024, desiredCount: 1 },
    tmsDatasetByTenant: { hanse: 'hanse', northwind: 'northwind' },
    tmsAdminDataset: 'hanse',
    personas: [persona('svc-ocean-import'), persona('ops-restricted')],
  },
};

export interface LoadedStage {
  readonly config: StageConfig;
  readonly settings: InfraSettings;
  /**
   * Why this configuration can be synthesised and must not be deployed. Empty for a deployable stage.
   * `scripts/deploy.ts` and `scripts/destroy.ts` refuse to act while it has an entry.
   */
  readonly synthOnly: readonly string[];
}

type Env = Readonly<Record<string, string | undefined>>;

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === '' ? undefined : value.trim();

/** Resolves the stage name from `BOSUN_STAGE` or a `-c stage=` context value. The default is `dev`. */
export function resolveStageName(contextValue: unknown, env: Env = process.env): StageName {
  const fromContext = typeof contextValue === 'string' ? nonEmpty(contextValue) : undefined;
  return StageNameSchema.parse(fromContext ?? nonEmpty(env.BOSUN_STAGE) ?? 'dev');
}

/**
 * Builds and validates the configuration of one stage.
 *
 * Accounts: `BOSUN_ACCOUNT_CELL`, `BOSUN_ACCOUNT_POOL` and `BOSUN_ACCOUNT_SANDBOX`, each falling back to
 * `CDK_DEFAULT_ACCOUNT` (the account of the current credentials, set by the CDK CLI). `dev` runs in one
 * account (`docs/DECISIONS.md` D-008), so there the three normally resolve to the same id.
 */
export function loadStage(stage: StageName, env: Env = process.env): LoadedStage {
  const synthOnly: string[] = [];
  const fallbackAccount = nonEmpty(env.CDK_DEFAULT_ACCOUNT);

  const account = (role: 'CELL' | 'POOL' | 'SANDBOX'): string => {
    const variable = `BOSUN_ACCOUNT_${role}`;
    const resolved = nonEmpty(env[variable]) ?? fallbackAccount;
    if (resolved === undefined || resolved === PLACEHOLDER_ACCOUNT) {
      synthOnly.push(`no account id for the ${role.toLowerCase()} role: set ${variable} or sign in`);
      return PLACEHOLDER_ACCOUNT;
    }
    return resolved;
  };

  const ownerEmail = nonEmpty(env.BOSUN_OWNER_EMAIL);
  if (ownerEmail === undefined) {
    synthOnly.push('no owner e-mail address for budget alerts and alarms: set BOSUN_OWNER_EMAIL');
  }

  const input: StageConfigInput = {
    stage,
    region: REGION,
    accounts: { cell: account('CELL'), pool: account('POOL'), sandbox: account('SANDBOX') },
    models: MODELS,
    budget: BUDGET,
    ownerEmail: ownerEmail ?? PLACEHOLDER_OWNER_EMAIL,
    tags: {},
  };

  return { config: StageConfigSchema.parse(input), settings: SETTINGS[stage], synthOnly };
}

// --- Inputs that exist only after an earlier deployment step ------------------------------------------

/**
 * Values that `scripts/deploy.ts` reads from AWS between stacks and passes to the next `cdk deploy` as
 * context (`-c name=value`). CloudFormation cannot produce any of them: an image digest comes from a
 * CodeBuild run (D-016), a public key from `kms:GetPublicKey`, and the others cross an account boundary.
 */
export interface DeployInputs {
  /** `sha256:…` digest of the control-plane image in the stage's ECR repository. */
  readonly controlPlaneImageDigest?: string;
  /** `sha256:…` digest of the agent-host image. */
  readonly agentHostImageDigest?: string;
  /** Base64 DER public key of the run-context signing key. */
  readonly runContextPublicKey?: string;
  /** Base64 DER public key of the approval-token signing key. */
  readonly approvalPublicKey?: string;
  /** `https://…cloudfront.net`: the web app's origin, known once the Web stack exists. */
  readonly webOrigin?: string;
  /** A verified Amazon SES identity to send from. Without it no tenant gets a `mail` target. */
  readonly mailFrom?: string;
  /** Tenants whose Slack bot token is stored in Secrets Manager. The others get no `slack` target. */
  readonly slackTenants?: readonly TenantId[];
  /** The sandbox TMS, when it runs in another account than the pool (a JSON document; see `SandboxConnection`). */
  readonly sandboxConnection?: SandboxConnection;
}

/** What a tenant slice needs to reach the sandbox TMS. */
export interface SandboxConnection {
  /** Base URL of the HTTP API, without a trailing slash. */
  readonly apiUrl: string;
  /** OpenID discovery URL of the sandbox identity provider. */
  readonly discoveryUrl: string;
  /** Per dataset: id of the sandbox client that may read that dataset. */
  readonly clientIds: Readonly<Record<string, string>>;
  /** Per dataset: ARN of the secret that holds `{ clientId, clientSecret }` of that client. */
  readonly clientSecretArns: Readonly<Record<string, string>>;
}

export const DEPLOY_INPUT_CONTEXT_KEYS = {
  controlPlaneImageDigest: 'controlPlaneImageDigest',
  agentHostImageDigest: 'agentHostImageDigest',
  runContextPublicKey: 'runContextPublicKey',
  approvalPublicKey: 'approvalPublicKey',
  webOrigin: 'webOrigin',
  mailFrom: 'mailFrom',
  slackTenants: 'slackTenants',
  sandboxConnection: 'sandboxConnection',
} as const satisfies Record<keyof DeployInputs, string>;
