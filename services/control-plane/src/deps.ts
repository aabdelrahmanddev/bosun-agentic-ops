import type { ModelBinding, ModelRole, StageName } from '@bosun/contracts';
import type { Clock, RandomBytes, Signer } from '@bosun/core';
import type { AssetPaths } from './assets.ts';
import type { Db } from './db/db.ts';
import type { TokenVerifier } from './http/auth.ts';
import type {
  ContextGraph,
  EvaluationRunner,
  ExecutionStarter,
  GatewayAdmin,
  PolicyAdmin,
  StateMachineAdmin,
  TenantObjects,
  WebhookSecrets,
} from './ports/aws.ts';
import type { ModelPort } from './ports/model.ts';

/** Everything outside the process the service talks to, as ports. `main.ts` wires AWS; tests wire fakes. */
export interface Ports {
  readonly model: ModelPort;
  readonly gateway: GatewayAdmin;
  readonly policyAdmin: PolicyAdmin;
  readonly stateMachines: StateMachineAdmin;
  readonly executions: ExecutionStarter;
  readonly objects: TenantObjects;
  readonly context: ContextGraph;
  readonly evaluations: EvaluationRunner;
  /** Signing secrets of webhook endpoints (D-028). */
  readonly webhookSecrets: WebhookSecrets;
  /** KMS key that signs approval tokens. */
  readonly approvalSigner: Signer;
  /** KMS key that signs bundle manifests at promotion. */
  readonly manifestSigner: Signer;
}

export interface Settings {
  readonly stage: StageName;
  readonly region: string;
  readonly poolAccountId: string;
  /** `iss` of approval tokens: the cell's issuer name. */
  readonly issuer: string;
  readonly models: Readonly<Record<ModelRole, ModelBinding>>;
  readonly assets: AssetPaths;
}

export interface Deps {
  readonly db: Db;
  readonly ports: Ports;
  readonly verifier: TokenVerifier;
  readonly clock: Clock;
  readonly random: RandomBytes;
  readonly settings: Settings;
}
