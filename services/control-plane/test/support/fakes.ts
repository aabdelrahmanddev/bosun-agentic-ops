import { createHmac } from 'node:crypto';
import {
  bundleObjectKey,
  type DeploymentRecord,
  DeploymentRecordSchema,
  deploymentRecordObjectKey,
  type EnforcementMode,
  type Environment,
  type JsonObject,
  type JsonValue,
  PlatformError,
  type StageName,
  stateMachineName,
  type TenantId,
  webhookSecretName,
} from '@bosun/contracts';
import type { Signer, Verifier } from '@bosun/core';
import type { Ports } from '../../src/deps.ts';
import type {
  ContextGraph,
  EvaluationRunner,
  ExecutionStarter,
  GatewayAdmin,
  PolicyAdmin,
  StateMachineAdmin,
  StoredObject,
  TenantObjects,
  WebhookSecrets,
} from '../../src/ports/aws.ts';
import { ScriptedModel } from './model.ts';

const POOL = '222222222222';
const REGION = 'eu-central-1';

export class FakeGateway implements GatewayAdmin {
  readonly registered: string[] = [];
  readonly calls: { tenantId: TenantId; tool: string; input: JsonObject }[] = [];
  answer: JsonValue = { shipmentRef: 'HF-SEA-10023', status: 'IN_TRANSIT' };

  /** `<tenant>/<env>/<connector>` whose OAuth consent a person completed at the provider. */
  readonly consented = new Set<string>();

  async registerTarget(request: Parameters<GatewayAdmin['registerTarget']>[0]) {
    const key = `${request.tenantId}/${request.environment}/${request.connector}`;
    this.registered.push(key);
    return request.auth === 'oauth_consent' && !this.consented.has(key)
      ? {
          targetId: `tgt-${request.connector}`,
          consentUrl: 'https://consent.example.com/authorize?x=1',
          hasCredential: false,
        }
      : { targetId: `tgt-${request.connector}`, hasCredential: true };
  }

  async callReadTool(request: Parameters<GatewayAdmin['callReadTool']>[0]): Promise<JsonValue> {
    this.calls.push({ tenantId: request.tenantId, tool: request.tool, input: request.input });
    return this.answer;
  }
}

export class FakePolicyAdmin implements PolicyAdmin {
  /** `<tenant>/<env>/<name>` to what the engine holds. */
  readonly policies = new Map<string, { text: string; mode: EnforcementMode; id: string }>();
  readonly modes = new Map<string, EnforcementMode>();
  #next = 0;

  async putPolicy(request: Parameters<PolicyAdmin['putPolicy']>[0]) {
    const key = `${request.tenantId}/${request.environment}/${request.name}`;
    const id = this.policies.get(key)?.id ?? `engine-${++this.#next}`;
    this.policies.set(key, { text: request.text, mode: request.mode, id });
    return { enginePolicyId: id };
  }

  async deletePolicy(request: Parameters<PolicyAdmin['deletePolicy']>[0]) {
    for (const [key, value] of this.policies) {
      if (
        key.startsWith(`${request.tenantId}/${request.environment}/`) &&
        value.id === request.enginePolicyId
      )
        this.policies.delete(key);
    }
  }

  async setEnforcementMode(request: Parameters<PolicyAdmin['setEnforcementMode']>[0]) {
    this.modes.set(`${request.tenantId}/${request.environment}`, request.mode);
  }

  /** `<tenant>/<env>` whose gateway cannot be read, as if `GetGateway` failed. */
  readonly unreadable = new Set<string>();

  /** A gateway nobody switched is in `ENFORCE`, as the tenant stacks declare it. */
  async getEnforcementMode(request: Parameters<PolicyAdmin['getEnforcementMode']>[0]) {
    const key = `${request.tenantId}/${request.environment}`;
    if (this.unreadable.has(key)) throw new Error('GetGateway failed');
    return this.modes.get(key) ?? 'ENFORCE';
  }

  async gatewayArn(request: { tenantId: TenantId; environment: Environment }) {
    return `arn:aws:bedrock-agentcore:${REGION}:${POOL}:gateway/bosun-dev-${request.tenantId}-${request.environment}-abc123`;
  }

  names(tenantId: string, environment: string): string[] {
    return [...this.policies.keys()]
      .filter((key) => key.startsWith(`${tenantId}/${environment}/`))
      .map((key) => key.split('/')[2] ?? '');
  }
}

export class FakeStateMachines implements StateMachineAdmin {
  readonly deployed: {
    tenantId: TenantId;
    environment: Environment;
    definition: JsonObject;
    versionArn: string;
  }[] = [];
  /** Answer the next deploy as the adapter does for a machine tagged for another tenant environment. */
  refuseNext = false;
  /** Runs once, inside the next deploy: something else happening while a promotion is in flight. */
  duringNextDeploy: (() => Promise<void>) | undefined;

  async deploy(request: Parameters<StateMachineAdmin['deploy']>[0]) {
    const during = this.duringNextDeploy;
    this.duringNextDeploy = undefined;
    await during?.();
    if (this.refuseNext) {
      this.refuseNext = false;
      throw new PlatformError(
        'isolation_violation',
        'The existing state machine is not tagged for this tenant environment; it was left unchanged.',
      );
    }
    const arn = `arn:aws:states:${REGION}:${POOL}:stateMachine:${stateMachineName('dev', request.tenantId, request.environment, request.workflow)}`;
    const versionArn = `${arn}:${this.deployed.length + 1}`;
    this.deployed.push({
      tenantId: request.tenantId,
      environment: request.environment,
      definition: request.definition,
      versionArn,
    });
    return { stateMachineArn: arn, versionArn };
  }

  executorAliasArn(environment: Environment): string {
    return `arn:aws:lambda:${REGION}:${POOL}:function:bosun-dev-executor-${environment}:live`;
  }
}

export class FakeExecutions implements ExecutionStarter {
  readonly started: Parameters<ExecutionStarter['start']>[0][] = [];
  readonly stopped: string[] = [];
  readonly taskResults: Parameters<ExecutionStarter['sendTaskResult']>[0][] = [];
  failStarts = 0;

  async start(request: Parameters<ExecutionStarter['start']>[0]) {
    if (this.failStarts > 0) {
      this.failStarts -= 1;
      throw new Error('throttled');
    }
    this.started.push(request);
    return { executionArn: `arn:aws:states:${REGION}:${POOL}:execution:x:${request.runId}` };
  }

  async stop(request: Parameters<ExecutionStarter['stop']>[0]) {
    this.stopped.push(request.runId);
  }

  async sendTaskResult(request: Parameters<ExecutionStarter['sendTaskResult']>[0]) {
    this.taskResults.push(request);
  }
}

/** The write time a listing shows for an object the test put without one. */
export const LISTED_AT = '2026-12-13T08:00:00.000Z';

export class FakeObjects implements TenantObjects {
  readonly objects = new Map<string, StoredObject>();

  async putBundle(request: Parameters<TenantObjects['putBundle']>[0]) {
    const key = bundleObjectKey(request.tenantId, request.bundle.bundleHash);
    this.objects.set(key, {
      body: new TextEncoder().encode(JSON.stringify(request.bundle)),
      contentType: 'application/json',
    });
    return key;
  }

  /** Every deployment record written, in order. */
  readonly records: DeploymentRecord[] = [];
  /** Fail the next deployment record write, as S3 would. */
  failNextRecord = false;

  async putDeploymentRecord(request: Parameters<TenantObjects['putDeploymentRecord']>[0]) {
    if (this.failNextRecord) {
      this.failNextRecord = false;
      throw new Error('PutObject failed');
    }
    const record = DeploymentRecordSchema.parse(request.record);
    const key = deploymentRecordObjectKey(record.tenantId, record.environment);
    this.records.push(record);
    this.objects.set(key, {
      body: new TextEncoder().encode(JSON.stringify(record)),
      contentType: 'application/json',
    });
    return key;
  }

  async putPayload(request: Parameters<TenantObjects['putPayload']>[0]) {
    if (!request.key.startsWith(`${request.tenantId}/`)) throw new Error('key outside the tenant');
    this.objects.set(request.key, { body: request.body, contentType: request.contentType });
  }

  /** Every read and listing, with the tenant whose session made it: what an isolation test checks. */
  readonly reads: { tenantId: TenantId; key: string }[] = [];
  /** When each object was written, for listings; objects put without a time show `LISTED_AT`. */
  readonly modified = new Map<string, string>();

  async getObject(request: { tenantId: TenantId; key: string }) {
    this.reads.push({ tenantId: request.tenantId, key: request.key });
    if (!request.key.startsWith(`${request.tenantId}/`)) return undefined;
    return this.objects.get(request.key);
  }

  async listKeys(request: { tenantId: TenantId; prefix: string }) {
    return (await this.listObjects(request)).map((object) => object.key);
  }

  async listObjects(request: { tenantId: TenantId; prefix: string }) {
    this.reads.push({ tenantId: request.tenantId, key: request.prefix });
    return [...this.objects.keys()]
      .filter((key) => key.startsWith(request.prefix) && key.startsWith(`${request.tenantId}/`))
      .sort()
      .map((key) => ({ key, lastModified: this.modified.get(key) ?? LISTED_AT }));
  }

  put(key: string, text: string, contentType = 'text/markdown', retainUntil?: string): void {
    this.objects.set(key, {
      body: new TextEncoder().encode(text),
      contentType,
      ...(retainUntil === undefined ? {} : { retainUntil }),
    });
  }

  text(key: string): string | undefined {
    const object = this.objects.get(key);
    return object === undefined ? undefined : new TextDecoder().decode(object.body);
  }
}

export class FakeContext implements ContextGraph {
  readonly published: { tenantId: TenantId; environment: Environment; name: string; version: number }[] = [];
  readonly queries: { tenantId: TenantId; persona: string; question: string }[] = [];

  async query(request: Parameters<ContextGraph['query']>[0]) {
    this.queries.push({ tenantId: request.tenantId, persona: request.persona, question: request.question });
    const commercial = request.persona === 'ops-lead';
    return {
      answer: commercial
        ? 'The re-weigh fee applies; Baltic Timber pays net 30.'
        : 'The re-weigh fee applies.',
      citations: [{ iri: 'ont:ReweighFeeRule', source: 'OPS-PR-014 §7.1' }],
      withheld: commercial ? [] : ['consignees.payment_terms', 'consignees.credit_limit_minor'],
      asOf: '2026-12-13T08:00:00.000Z',
    };
  }

  async publishOntology(request: Parameters<ContextGraph['publishOntology']>[0]) {
    this.published.push({
      tenantId: request.tenantId,
      environment: request.environment,
      name: request.name,
      version: request.version,
    });
    return {
      agentContextArn: `arn:aws:context:${REGION}:${POOL}:agent-context/${request.tenantId}-${request.environment}`,
    };
  }
}

export class FakeEvaluations implements EvaluationRunner {
  pass = true;

  async run() {
    return {
      suite: 'smoke',
      status: this.pass ? ('passed' as const) : ('failed' as const),
      cases: [
        {
          caseId: 'golden-1',
          kind: 'golden' as const,
          passed: this.pass,
          grader: 'exact',
          modelId: 'test-model',
        },
      ],
      forbiddenEffects: 0,
      completedAt: '2026-12-13T09:05:00.000Z',
    };
  }
}

/**
 * Secrets Manager for webhook signing secrets, in memory, under the names and with the tags the adapter uses.
 * `delete` stands in for a secret removed outside the platform; `reads` counts the lookups.
 */
export class FakeWebhookSecrets implements WebhookSecrets {
  readonly secrets = new Map<string, { value: string; tags: Record<string, string> }>();
  reads = 0;
  readonly #stage: StageName;

  constructor(stage: StageName = 'dev') {
    this.#stage = stage;
  }

  async create(request: { tenantId: TenantId; hookId: string; secret: string }): Promise<string> {
    const name = webhookSecretName(this.#stage, request.tenantId, request.hookId);
    if (this.secrets.has(name)) throw new PlatformError('conflict', `Secret ${name} exists.`);
    this.secrets.set(name, {
      value: request.secret,
      tags: { project: 'workflow-os', env: this.#stage, 'bosun:tenant': request.tenantId },
    });
    return name;
  }

  async read(request: { tenantId: TenantId; hookId: string }): Promise<string | undefined> {
    this.reads += 1;
    return this.secrets.get(webhookSecretName(this.#stage, request.tenantId, request.hookId))?.value;
  }

  delete(name: string): void {
    this.secrets.delete(name);
  }
}

/** HMAC stands in for KMS signing; the verifier checks the same key. */
export class FakeSigner implements Signer, Verifier {
  readonly keyId: string;
  readonly #key: string;

  constructor(keyId: string) {
    this.keyId = keyId;
    this.#key = `secret-of-${keyId}`;
  }

  async sign(message: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(createHmac('sha256', this.#key).update(message).digest());
  }

  async verify(input: { keyId: string; message: Uint8Array; signature: Uint8Array }): Promise<boolean> {
    if (input.keyId !== this.keyId) return false;
    return Buffer.from(await this.sign(input.message)).equals(Buffer.from(input.signature));
  }
}

export interface FakePorts extends Ports {
  readonly model: ScriptedModel;
  readonly gateway: FakeGateway;
  readonly policyAdmin: FakePolicyAdmin;
  readonly stateMachines: FakeStateMachines;
  readonly executions: FakeExecutions;
  readonly objects: FakeObjects;
  readonly context: FakeContext;
  readonly evaluations: FakeEvaluations;
  readonly webhookSecrets: FakeWebhookSecrets;
  readonly approvalSigner: FakeSigner;
  readonly manifestSigner: FakeSigner;
}

export function fakePorts(): FakePorts {
  return {
    model: new ScriptedModel(),
    gateway: new FakeGateway(),
    policyAdmin: new FakePolicyAdmin(),
    stateMachines: new FakeStateMachines(),
    executions: new FakeExecutions(),
    objects: new FakeObjects(),
    context: new FakeContext(),
    evaluations: new FakeEvaluations(),
    webhookSecrets: new FakeWebhookSecrets(),
    approvalSigner: new FakeSigner('approval-key'),
    manifestSigner: new FakeSigner('manifest-key'),
  };
}

export { POOL };
