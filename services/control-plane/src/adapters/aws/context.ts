import {
  AgenticRetrieveCommand,
  ContextClient,
  CreateAgentContextCommand,
  CreateOntologyCommand,
  ListAgentContextsCommand,
} from '@aws-sdk/client-context';
import { GetParameterCommand, ParameterNotFound, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import {
  agentContextName,
  type Environment,
  PlatformError,
  PROJECT_TAG_VALUE,
  TAG_KEYS,
  type TenantId,
  tenantParameterName,
} from '@bosun/contracts';
import type { ContextGraph } from '../../ports/aws.ts';
import type { PoolSessions } from './sessions.ts';
import type { PoolTarget } from './sfn.ts';

/**
 * AWS Context in the pool account. Queries are `AgenticRetrieve` calls signed with the persona's role, so the
 * answer is filtered by what that persona may read. Ontology versions are uploaded with the deployer role
 * (`CreateOntology`, Turtle), which also creates the environment's Agent Context the first time and records its
 * ARN in the tenant parameter shared components read (D-011).
 */
export class AwsContextGraph implements ContextGraph {
  readonly #target: PoolTarget;
  readonly #sessions: PoolSessions;
  readonly #deployer: ContextClient;
  readonly #ssm: SSMClient;

  constructor(target: PoolTarget, sessions: PoolSessions) {
    this.#target = target;
    this.#sessions = sessions;
    const credentials = sessions.provider('deployer');
    this.#deployer = new ContextClient({ region: target.region, credentials, maxAttempts: 3 });
    this.#ssm = new SSMClient({ region: target.region, credentials, maxAttempts: 3 });
  }

  async query(request: Parameters<ContextGraph['query']>[0]) {
    const agentContextId = await this.#agentContextArn(request.tenantId, request.environment, request.signal);
    if (agentContextId === undefined)
      throw new PlatformError('conflict', `The ${request.environment} graph has not been built yet.`);
    const client = new ContextClient({
      region: this.#target.region,
      credentials: this.#sessions.personaProvider(request.tenantId, request.persona),
      maxAttempts: 2,
    });
    const output = await client.send(
      new AgenticRetrieveCommand({ agentContextId, messages: [{ role: 'USER', content: request.question }] }),
      request.signal === undefined ? {} : { abortSignal: request.signal },
    );
    const citations = (output.citations ?? []).flatMap((citation) =>
      (citation.references ?? []).flatMap((reference) => {
        const source = reference.documentId ?? reference.nodeId;
        return source === undefined ? [] : [{ source }];
      }),
    );
    return {
      answer: output.answer ?? '',
      citations,
      // The service filters for the persona without saying what it left out; the API shows the persona's
      // configured view instead (see the context module).
      withheld: [],
      asOf: new Date().toISOString(),
    };
  }

  async publishOntology(request: Parameters<ContextGraph['publishOntology']>[0]) {
    const { stage } = this.#target;
    const name = agentContextName(stage, request.tenantId, request.environment);
    const tags = {
      [TAG_KEYS.project]: PROJECT_TAG_VALUE,
      [TAG_KEYS.stage]: stage,
      [TAG_KEYS.tenant]: request.tenantId,
      [TAG_KEYS.environment]: request.environment,
    };
    const options = request.signal === undefined ? {} : { abortSignal: request.signal };
    await this.#deployer.send(
      new CreateOntologyCommand({
        name: `${name}-v${request.version}`,
        description: `${request.name} version ${request.version}`,
        sourceFormat: 'TURTLE',
        source: request.turtle,
        tags,
        clientToken: `${name}-v${request.version}`,
      }),
      options,
    );
    const existing = await this.#agentContextArn(request.tenantId, request.environment, request.signal);
    if (existing !== undefined) return { agentContextArn: existing };
    const found = await this.#findAgentContext(name, request.signal);
    const arn =
      found ??
      (
        await this.#deployer.send(
          new CreateAgentContextCommand({
            name,
            description: `Bosun ${request.tenantId} ${request.environment}`,
            connectionMappings: [],
            tags,
            clientToken: name,
          }),
          options,
        )
      ).arn;
    if (arn === undefined) throw new PlatformError('internal', 'CreateAgentContext returned no ARN.');
    await this.#ssm.send(
      new PutParameterCommand({
        Name: tenantParameterName(stage, request.tenantId, request.environment, 'agent-context-arn'),
        Value: arn,
        Type: 'String',
        Overwrite: true,
      }),
      options,
    );
    return { agentContextArn: arn };
  }

  async #agentContextArn(
    tenantId: TenantId,
    environment: Environment,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    try {
      const output = await this.#ssm.send(
        new GetParameterCommand({
          Name: tenantParameterName(this.#target.stage, tenantId, environment, 'agent-context-arn'),
        }),
        signal === undefined ? {} : { abortSignal: signal },
      );
      const value = output.Parameter?.Value;
      return value === undefined || value === '' || value === 'none' ? undefined : value;
    } catch (error) {
      if (error instanceof ParameterNotFound) return undefined;
      throw error;
    }
  }

  async #findAgentContext(name: string, signal?: AbortSignal): Promise<string | undefined> {
    let token: string | undefined;
    do {
      const page = await this.#deployer.send(
        new ListAgentContextsCommand({ ...(token === undefined ? {} : { nextToken: token }) }),
        signal === undefined ? {} : { abortSignal: signal },
      );
      const found = page.items?.find((item) => item.name === name);
      if (found !== undefined) return found.arn;
      token = page.nextToken;
    } while (token !== undefined);
    return undefined;
  }
}
