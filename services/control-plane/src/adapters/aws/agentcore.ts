import {
  BedrockAgentCoreControlClient,
  CreatePolicyCommand,
  DeletePolicyCommand,
  GetGatewayCommand,
  ListGatewayTargetsCommand,
  ListPoliciesCommand,
  ResourceNotFoundException,
  UpdateGatewayCommand,
  UpdatePolicyCommand,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import {
  EnforcementModeSchema,
  type Environment,
  JsonValueSchema,
  laneClientSecretName,
  laneOAuthScope,
  PlatformError,
  type TenantId,
  type TenantParameter,
  tenantParameterName,
} from '@bosun/contracts';
import { z } from 'zod';
import type { GatewayAdmin, PolicyAdmin } from '../../ports/aws.ts';
import type { PoolSessions } from './sessions.ts';
import type { PoolTarget } from './sfn.ts';

/**
 * AgentCore Gateway and Policy in the pool account, through the deployer role. The environment stacks create the
 * gateways, their targets and the policy engines (CloudFormation); this adapter finds them through the tenant
 * parameters the stacks write, manages the policies the control plane owns at run time (variants and custom
 * policies), and calls one read tool for a connection test on the step lane.
 */

const CALL_TIMEOUT_MS = 10_000;

export class AgentCoreAdmin implements GatewayAdmin, PolicyAdmin {
  readonly #target: PoolTarget;
  readonly #sessions: PoolSessions;
  readonly #control: BedrockAgentCoreControlClient;
  readonly #ssm: SSMClient;
  readonly #parameters = new Map<string, string>();

  /** `clients` is for tests; in production both clients sign with the deployer role. */
  constructor(
    target: PoolTarget,
    sessions: PoolSessions,
    clients: { control?: BedrockAgentCoreControlClient; ssm?: SSMClient } = {},
  ) {
    this.#target = target;
    this.#sessions = sessions;
    const credentials = sessions.provider('deployer');
    this.#control =
      clients.control ??
      new BedrockAgentCoreControlClient({ region: target.region, credentials, maxAttempts: 3 });
    this.#ssm = clients.ssm ?? new SSMClient({ region: target.region, credentials, maxAttempts: 3 });
  }

  /** A tenant parameter of the pool account, cached: the stacks write them once per environment. */
  async #parameter(
    tenantId: TenantId,
    environment: Environment,
    name: TenantParameter,
    signal?: AbortSignal,
  ): Promise<string> {
    const parameterName = tenantParameterName(this.#target.stage, tenantId, environment, name);
    const cached = this.#parameters.get(parameterName);
    if (cached !== undefined) return cached;
    const output = await this.#ssm.send(
      new GetParameterCommand({ Name: parameterName }),
      signal === undefined ? {} : { abortSignal: signal },
    );
    const value = output.Parameter?.Value;
    if (value === undefined || value === '')
      throw new PlatformError('conflict', `The environment has no ${name} yet.`);
    this.#parameters.set(parameterName, value);
    return value;
  }

  async #engineId(tenantId: TenantId, environment: Environment, signal?: AbortSignal): Promise<string> {
    const arn = await this.#parameter(tenantId, environment, 'policy-engine-arn', signal);
    return arn.slice(arn.lastIndexOf('/') + 1);
  }

  // --- Gateway ---------------------------------------------------------------------------------------

  async gatewayArn(request: Parameters<PolicyAdmin['gatewayArn']>[0]): Promise<string> {
    return this.#parameter(request.tenantId, request.environment, 'gateway-arn', request.signal);
  }

  /**
   * Finds the gateway target the environment stack registered for the connector. The stacks own the targets and
   * their credential providers (the deployer may not create either), so a connector without a target is refused
   * with what is missing rather than created half-way.
   */
  async registerTarget(request: Parameters<GatewayAdmin['registerTarget']>[0]) {
    const gatewayArn = await this.gatewayArn(request);
    const options = request.signal === undefined ? {} : { abortSignal: request.signal };
    let token: string | undefined;
    do {
      const page = await this.#control.send(
        new ListGatewayTargetsCommand({
          gatewayIdentifier: gatewayArn,
          ...(token === undefined ? {} : { nextToken: token }),
        }),
        options,
      );
      const found = page.items?.find((target) => target.name === request.target);
      if (found?.targetId !== undefined) {
        return { targetId: found.targetId, hasCredential: found.status === 'READY' };
      }
      token = page.nextToken;
    } while (token !== undefined);
    throw new PlatformError(
      'conflict',
      `The ${request.environment} gateway has no "${request.target}" target; the environment stack registers it.`,
    );
  }

  /** One MCP `tools/call` through the environment's gateway with a step-lane token: what a step would do. */
  async callReadTool(request: Parameters<GatewayAdmin['callReadTool']>[0]) {
    const signal = AbortSignal.any([
      AbortSignal.timeout(CALL_TIMEOUT_MS),
      ...(request.signal === undefined ? [] : [request.signal]),
    ]);
    const [url, tokenEndpoint] = await Promise.all([
      this.#parameter(request.tenantId, request.environment, 'gateway-url', signal),
      this.#parameter(request.tenantId, request.environment, 'lane-token-endpoint', signal),
    ]);
    const token = await this.#laneToken(request.tenantId, request.environment, tokenEndpoint, signal);
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: request.tool, arguments: request.input },
      }),
      signal,
    });
    if (!response.ok) throw new PlatformError('tool_failed', `The gateway answered ${response.status}.`);
    const body = McpResultSchema.safeParse(await response.json());
    if (!body.success)
      throw new PlatformError('tool_failed', 'The gateway answered outside the MCP protocol.');
    if (body.data.error !== undefined) throw new PlatformError('tool_failed', body.data.error.message);
    return JsonValueSchema.parse(body.data.result ?? null);
  }

  async #laneToken(
    tenantId: TenantId,
    environment: Environment,
    endpoint: string,
    signal: AbortSignal,
  ): Promise<string> {
    // Read with a reader session of the tenant: the lane client secret is the tenant environment's, not the platform's.
    const secrets = new SecretsManagerClient({
      region: this.#target.region,
      credentials: this.#sessions.provider('reader', { tenantId, environment }),
    });
    const secret = await secrets.send(
      new GetSecretValueCommand({
        SecretId: laneClientSecretName(this.#target.stage, tenantId, environment, 'step'),
      }),
      { abortSignal: signal },
    );
    const client = LaneClientSchema.safeParse(JSON.parse(secret.SecretString ?? 'null'));
    if (!client.success) throw new PlatformError('internal', 'The lane client secret is not well-formed.');
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${client.data.clientId}:${client.data.clientSecret}`).toString('base64')}`,
      },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        scope: laneOAuthScope('step'),
      }).toString(),
      signal,
    });
    if (!response.ok)
      throw new PlatformError('unauthenticated', `The lane token endpoint answered ${response.status}.`);
    return TokenSchema.parse(await response.json()).access_token;
  }

  /**
   * The gateway-wide mode. The gateway's other settings are sent back unchanged: `UpdateGateway` replaces the
   * whole configuration.
   */
  async setEnforcementMode(request: Parameters<PolicyAdmin['setEnforcementMode']>[0]): Promise<void> {
    const gatewayArn = await this.gatewayArn(request);
    const options = request.signal === undefined ? {} : { abortSignal: request.signal };
    const gateway = await this.#control.send(
      new GetGatewayCommand({ gatewayIdentifier: gatewayArn }),
      options,
    );
    const engine = gateway.policyEngineConfiguration;
    if (engine === undefined)
      throw new PlatformError('conflict', 'The gateway has no policy engine attached.');
    await this.#control.send(
      new UpdateGatewayCommand({
        gatewayIdentifier: gatewayArn,
        name: gateway.name,
        roleArn: gateway.roleArn,
        authorizerType: gateway.authorizerType,
        ...(gateway.description === undefined ? {} : { description: gateway.description }),
        ...(gateway.protocolType === undefined ? {} : { protocolType: gateway.protocolType }),
        ...(gateway.protocolConfiguration === undefined
          ? {}
          : { protocolConfiguration: gateway.protocolConfiguration }),
        ...(gateway.authorizerConfiguration === undefined
          ? {}
          : { authorizerConfiguration: gateway.authorizerConfiguration }),
        ...(gateway.kmsKeyArn === undefined ? {} : { kmsKeyArn: gateway.kmsKeyArn }),
        ...(gateway.interceptorConfigurations === undefined
          ? {}
          : { interceptorConfigurations: gateway.interceptorConfigurations }),
        ...(gateway.exceptionLevel === undefined ? {} : { exceptionLevel: gateway.exceptionLevel }),
        policyEngineConfiguration: { arn: engine.arn, mode: request.mode },
      }),
      options,
    );
  }

  /** The mode as the gateway has it now (D-026): a stack deploy may have reset it to `ENFORCE`. */
  async getEnforcementMode(request: Parameters<PolicyAdmin['getEnforcementMode']>[0]) {
    const gatewayArn = await this.gatewayArn(request);
    const gateway = await this.#control.send(
      new GetGatewayCommand({ gatewayIdentifier: gatewayArn }),
      request.signal === undefined ? {} : { abortSignal: request.signal },
    );
    const mode = EnforcementModeSchema.safeParse(gateway.policyEngineConfiguration?.mode);
    // No engine means no policy decides anything; reporting either mode for it would be untrue.
    if (!mode.success) {
      throw new PlatformError(
        'conflict',
        `The ${request.environment} gateway has no policy engine attached, or reports a mode this service does not know.`,
      );
    }
    return mode.data;
  }

  // --- Policies ------------------------------------------------------------------------------------------

  async putPolicy(request: Parameters<PolicyAdmin['putPolicy']>[0]) {
    const policyEngineId = await this.#engineId(request.tenantId, request.environment, request.signal);
    const options = request.signal === undefined ? {} : { abortSignal: request.signal };
    // Cedar policies as Cedar; Dogwood (temporal) statements through the generic statement member.
    const definition =
      request.language === 'cedar'
        ? { cedar: { statement: request.text } }
        : { policy: { statement: request.text } };
    const enforcementMode = request.mode === 'ENFORCE' ? 'ACTIVE' : 'LOG_ONLY';
    const existing = await this.#findPolicy(policyEngineId, request.name, request.signal);
    if (existing !== undefined) {
      await this.#control.send(
        new UpdatePolicyCommand({
          policyEngineId,
          policyId: existing,
          definition,
          enforcementMode,
          description: { optionalValue: request.description.slice(0, 4000) },
        }),
        options,
      );
      return { enginePolicyId: existing };
    }
    const created = await this.#control.send(
      new CreatePolicyCommand({
        policyEngineId,
        name: request.name,
        definition,
        description: request.description.slice(0, 4000),
        enforcementMode,
        // A policy that does not validate against the gateway's schema is refused, not stored.
        validationMode: 'FAIL_ON_ANY_FINDINGS',
      }),
      options,
    );
    if (created.policyId === undefined) throw new PlatformError('internal', 'CreatePolicy returned no id.');
    return { enginePolicyId: created.policyId };
  }

  async deletePolicy(request: Parameters<PolicyAdmin['deletePolicy']>[0]): Promise<void> {
    const policyEngineId = await this.#engineId(request.tenantId, request.environment, request.signal);
    try {
      await this.#control.send(
        new DeletePolicyCommand({ policyEngineId, policyId: request.enginePolicyId }),
        request.signal === undefined ? {} : { abortSignal: request.signal },
      );
    } catch (error) {
      if (!(error instanceof ResourceNotFoundException)) throw error;
    }
  }

  async #findPolicy(policyEngineId: string, name: string, signal?: AbortSignal): Promise<string | undefined> {
    let token: string | undefined;
    do {
      const page = await this.#control.send(
        new ListPoliciesCommand({ policyEngineId, ...(token === undefined ? {} : { nextToken: token }) }),
        signal === undefined ? {} : { abortSignal: signal },
      );
      const found = page.policies?.find((policy) => policy.name === name);
      if (found?.policyId !== undefined) return found.policyId;
      token = page.nextToken;
    } while (token !== undefined);
    return undefined;
  }
}

const LaneClientSchema = z.object({ clientId: z.string().min(1), clientSecret: z.string().min(1) });
const TokenSchema = z.object({ access_token: z.string().min(1) });
const McpResultSchema = z.object({
  jsonrpc: z.literal('2.0'),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});
