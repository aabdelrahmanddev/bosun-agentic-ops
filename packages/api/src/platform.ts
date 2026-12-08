import { createHash } from 'node:crypto';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { S3Client } from '@aws-sdk/client-s3';
import pg from 'pg';
import { ModelGateway, type ModelCatalogEntry, type ModelProvider } from '@platform/core';
import { CONNECTORS } from './connectors/catalog';
import { SandboxSystems } from './connectors/sandbox';
import { PgPoolDb, PgliteDb, j, migrate, pgPoolConfig, type Db } from './db';
import { BedrockProvider, modelCatalog } from './models/bedrock';
import { DemoModelProvider } from './models/demo-model';
import { AgentService } from './services/agents';
import { ApprovalService } from './services/approvals';
import { AuthService } from './services/auth';
import { ContextService } from './services/context';
import { ControlsService } from './services/controls';
import { WorkflowEngine } from './services/engine';
import { AuditService, PolicyService, QuotaService, UsageService } from './services/governance';
import {
  AwsSecretsManagerStore,
  LocalFsObjectStore,
  LocalSecretStore,
  MemoryObjectStore,
  S3ObjectStore,
  TestClock,
  systemClock,
  type Clock,
  type ObjectStore,
  type SecretStore,
} from './services/infra';
import { TenantService } from './services/tenants';
import { ToolService } from './services/tools';
import { WorkflowService } from './services/workflows';

export interface PlatformConfig {
  jwtSecret: string;
  authMode: 'dev' | 'oidc';
  /** OIDC (Amazon Cognito or the customer's IdP). authorize/token/clientId are public values the SPA uses for PKCE. */
  oidc?: { issuer: string; audience: string; jwksUrl?: string; authorizeUrl?: string; tokenUrl?: string; clientId?: string; scopes: string };
  publicBaseUrl: string;
  /** maximum nesting of workflow → sub-workflow / agent → workflow / agent → sub-agent */
  maxRunDepth: number;
  workerLeaseMs: number;
  modelProvider: 'demo' | 'bedrock';
}

/** Fault injection switches used by the failure-boundary tests and the demo's "chaos" panel (dev mode only). */
export interface Faults {
  policyStoreDown?: boolean;
  contextDown?: boolean;
  /** the secret store (Secrets Manager) is unreachable */
  secretStoreDown?: boolean;
  crashAfterNode?: string;
}

/**
 * Composition root. Every adapter is chosen here from configuration, so the same services run against
 * PGlite + in-memory adapters (tests, laptop) or Aurora + S3 + Secrets Manager + Bedrock (AWS).
 */
export class Platform {
  readonly faults: Faults = {};
  readonly audit: AuditService;
  readonly usage: UsageService;
  readonly quota: QuotaService;
  readonly policies: PolicyService;
  readonly controls: ControlsService;
  readonly tools: ToolService;
  readonly approvals: ApprovalService;
  readonly context: ContextService;
  readonly tenants: TenantService;
  readonly agents: AgentService;
  readonly workflows: WorkflowService;
  readonly engine: WorkflowEngine;
  readonly auth: AuthService;
  readonly models: ModelGateway;

  constructor(
    readonly db: Db,
    readonly clock: Clock,
    readonly config: PlatformConfig,
    readonly secrets: SecretStore,
    readonly storage: ObjectStore,
    readonly sandbox: SandboxSystems,
    providers: ModelProvider[],
    readonly modelCatalog: ModelCatalogEntry[],
    readonly demoModel?: DemoModelProvider,
  ) {
    this.audit = new AuditService(this);
    this.usage = new UsageService(this);
    this.quota = new QuotaService(this);
    this.policies = new PolicyService(this);
    this.controls = new ControlsService(this);
    this.approvals = new ApprovalService(this);
    this.tools = new ToolService(this);
    this.context = new ContextService(this);
    this.tenants = new TenantService(this);
    this.agents = new AgentService(this);
    this.workflows = new WorkflowService(this);
    this.engine = new WorkflowEngine(this);
    this.auth = new AuthService(this);
    this.models = new ModelGateway({
      providers,
      catalog: modelCatalog,
      routing: async (tenantId) => {
        const l = await this.db.tenant(tenantId, (q) => q.one<{ allowed_models: string[] | null }>('select allowed_models from tenant_limits'));
        return { allowedModels: l?.allowed_models ?? undefined };
      },
      remainingBudgetUsd: (tenantId) => this.quota.remainingBudgetUsd(tenantId),
      scopedBudgets: (req) => this.controls.scopedBudgets(req),
      recordUsage: (req, res) =>
        this.usage.recordTx({
          tenantId: req.tenantId,
          kind: 'model',
          quantity: res.usage.inputTokens + res.usage.outputTokens,
          unit: 'tokens',
          costUsd: res.costUsd,
          model: res.modelId,
          workspaceId: req.attribution.workspaceId ?? null,
          userId: req.attribution.userId ?? null,
          agentId: req.attribution.agentId ?? null,
          workflowId: req.attribution.workflowId ?? null,
          runId: req.attribution.runId ?? null,
          details: { task: req.task, provider: res.provider, inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, fallbackUsed: res.fallbackUsed, latencyMs: res.latencyMs, nodeId: req.attribution.nodeId },
        }),
      now: () => this.clock.now().getTime(),
      breaker: { failureThreshold: 3, cooldownMs: 30_000 },
    });
  }

  async close() {
    await this.db.close();
  }
}

/** Seed the global connector registry (definitions only). Idempotent. */
export async function syncConnectorRegistry(db: Db) {
  await db.system(async (q) => {
    for (const c of CONNECTORS) {
      await q.q(
        `insert into connectors (id, name, version, category, spec) values ($1, $2, $3, $4, $5::jsonb)
         on conflict (id) do update set name = excluded.name, version = excluded.version, category = excluded.category, spec = excluded.spec, updated_at = now()`,
        [c.id, c.name, c.version, c.category, j(c)],
      );
    }
  });
}

function keyFrom(material: string): Buffer {
  return createHash('sha256').update(material).digest();
}

export interface CreatePlatformOptions {
  env?: NodeJS.ProcessEnv;
  db?: Db;
  clock?: Clock;
}

export async function createPlatform(opts: CreatePlatformOptions = {}): Promise<Platform> {
  const env = opts.env ?? process.env;
  const authMode = (env.AUTH_MODE ?? 'dev') as 'dev' | 'oidc';
  const modelProvider = (env.MODEL_PROVIDER ?? 'demo') as 'demo' | 'bedrock';
  if (env.NODE_ENV === 'production' && authMode === 'dev') throw new Error('AUTH_MODE=dev is not allowed when NODE_ENV=production');
  // Real infrastructure configured → refuse the built-in development secrets, whatever NODE_ENV says.
  // A local AWS emulator (AWS_ENDPOINT_URL, used by `npm run demo:aws` and compose) does not count as real infrastructure.
  const realInfra = Boolean(env.DB_HOST || env.DATABASE_URL?.includes('.rds.amazonaws.com') || ((env.S3_BUCKET || env.SECRETS_BACKEND === 'aws') && !env.AWS_ENDPOINT_URL));
  if (realInfra && authMode === 'dev' && env.ALLOW_DEV_AUTH_WITH_REAL_INFRA !== 'true') throw new Error('AUTH_MODE=dev is not allowed with real AWS infrastructure configured');
  if (realInfra && env.SECRETS_BACKEND !== 'aws' && !env.SECRETS_MASTER_KEY) throw new Error('SECRETS_MASTER_KEY is required when real infrastructure is configured');
  if (authMode === 'oidc' && (!env.OIDC_ISSUER || !env.OIDC_AUDIENCE)) throw new Error('AUTH_MODE=oidc requires OIDC_ISSUER and OIDC_AUDIENCE');
  const jwtSecret = env.JWT_SECRET ?? (authMode === 'dev' ? 'dev-only-jwt-secret-change-me-0123456789' : '');
  if (jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');

  let db = opts.db;
  if (!db) {
    const poolConfig = pgPoolConfig(env, Number(env.DB_POOL_SIZE ?? 10));
    if (poolConfig) {
      db = new PgPoolDb(new pg.Pool(poolConfig), { tenantRole: 'app_user', systemRole: 'app_system' });
    } else {
      db = await PgliteDb.create(env.PGLITE_DATA_DIR || undefined);
    }
  }
  if (env.AUTO_MIGRATE !== 'false') await migrate(db);
  await syncConnectorRegistry(db);

  const secrets: SecretStore =
    env.SECRETS_BACKEND === 'aws'
      ? new AwsSecretsManagerStore(env.SECRETS_PREFIX ?? 'agentic-platform', env.SECRETS_KMS_KEY_ID)
      : new LocalSecretStore(db, keyFrom(env.SECRETS_MASTER_KEY ?? 'dev-only-master-key-change-me-0123456789'));
  const storage: ObjectStore = env.S3_BUCKET
    ? new S3ObjectStore(env.S3_BUCKET, env.S3_KMS_KEY_ID, new S3Client({ forcePathStyle: env.S3_FORCE_PATH_STYLE === 'true' }))
    : env.LOCAL_STORAGE_DIR
      ? new LocalFsObjectStore(env.LOCAL_STORAGE_DIR)
      : new MemoryObjectStore();

  const demo = new DemoModelProvider();
  const providers: ModelProvider[] = modelProvider === 'bedrock' ? [new BedrockProvider(new BedrockRuntimeClient({ region: env.BEDROCK_REGION ?? env.AWS_REGION, maxAttempts: 1 }))] : [demo];
  const config: PlatformConfig = {
    jwtSecret,
    authMode,
    oidc: env.OIDC_ISSUER
      ? {
          issuer: env.OIDC_ISSUER,
          audience: env.OIDC_AUDIENCE ?? '',
          jwksUrl: env.OIDC_JWKS_URL || undefined,
          authorizeUrl: env.OIDC_AUTHORIZE_URL || undefined,
          tokenUrl: env.OIDC_TOKEN_URL || undefined,
          clientId: env.OIDC_CLIENT_ID || env.OIDC_AUDIENCE || undefined,
          scopes: env.OIDC_SCOPES ?? 'openid email profile',
        }
      : undefined,
    publicBaseUrl: env.PUBLIC_BASE_URL ?? `http://localhost:${env.PORT ?? 8080}`,
    maxRunDepth: Number(env.MAX_RUN_DEPTH ?? 5),
    workerLeaseMs: Number(env.WORKER_LEASE_MS ?? 60_000),
    modelProvider,
  };
  return new Platform(db, opts.clock ?? systemClock, config, secrets, storage, new SandboxSystems(), providers, modelCatalog(env), demo);
}

/** In-memory platform for tests: real Postgres semantics (PGlite, RLS), deterministic clock and model. */
export async function createTestPlatform(): Promise<Platform> {
  return createPlatform({ env: { AUTH_MODE: 'dev', MODEL_PROVIDER: 'demo', WORKER_LEASE_MS: '60000' }, clock: new TestClock() });
}
