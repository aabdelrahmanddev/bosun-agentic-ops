import { Sha256 } from '@aws-crypto/sha256-js';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import {
  type Persona,
  PlatformError,
  personaRoleName,
  roleArn,
  type StageName,
  type TenantId,
} from '@bosun/contracts';
import { type FetchLike, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SignatureV4 } from '@smithy/signature-v4';
import { McpClient } from '@strands-agents/sdk';
import type { ToolSession } from '../gateway.ts';

/**
 * Live queries of the tenant environment's context graph (an AWS Context agent context, §6.7), over its MCP
 * server, signed with SigV4 under the role of the persona the run acts for. The data layer filters each answer
 * for that persona; the host adds nothing to it.
 *
 * Everything AWS-specific about the endpoint is in this file, behind `ContextGraph`:
 *
 * - VERIFIED from the installed `@aws-sdk/client-context` 3.1189.0 (2026-12-13): the service's signing name is
 *   `context`, its API endpoint is `https://context.{region}.{dualStackDnsSuffix}`, the agent context ARN is
 *   `arn:<partition>:context:<region>:<account>:agent-context/<id>`, and an agent context has an MCP server
 *   (`mcpServerUrl` is documented for workforce sign-in as "the agent context's MCP endpoint").
 * - UNVERIFIED: the URL of that MCP endpoint for a SigV4 caller, whether it is signed with the service name
 *   `context`, and the MCP names of the tools (`SearchAgentContext`, `TraverseAgentContext` as the design and
 *   the API operation names say). The URL is therefore configuration (`AGENT_CONTEXT_MCP_URL`, with `{region}`
 *   and `{agentContextId}` placeholders) and not derived; without it the host runs on the context pack alone.
 */

/** The context tools an agent may be shown. Other tools of the server (`ExecuteSql`, writes) never are. */
export const CONTEXT_TOOL_NAMES: ReadonlySet<string> = new Set([
  'SearchAgentContext',
  'TraverseAgentContext',
]);

export interface ContextSessionRequest {
  readonly agentContextArn: string;
  readonly persona: Persona;
  /** Names the persona session in CloudTrail. */
  readonly runId: string;
  readonly signal: AbortSignal;
}

export interface ContextGraph {
  /** A session with the context tools only. Throws when the graph cannot be reached. */
  open(request: ContextSessionRequest): Promise<ToolSession>;
}

const AGENT_CONTEXT_ARN = /^arn:(aws[a-z-]*):context:([a-z0-9-]+):(\d{12}):agent-context\/([A-Za-z0-9._-]+)$/;

export interface ParsedAgentContextArn {
  readonly partition: string;
  readonly region: string;
  readonly accountId: string;
  readonly agentContextId: string;
}

export function parseAgentContextArn(arn: string): ParsedAgentContextArn {
  const match = AGENT_CONTEXT_ARN.exec(arn);
  const [, partition, region, accountId, agentContextId] = match ?? [];
  if (
    partition === undefined ||
    region === undefined ||
    accountId === undefined ||
    agentContextId === undefined
  ) {
    throw new PlatformError('internal', 'The agent context ARN is not well-formed.');
  }
  return { partition, region, accountId, agentContextId };
}

export function contextMcpUrl(template: string, arn: ParsedAgentContextArn): URL {
  return new URL(
    template
      .replaceAll('{region}', encodeURIComponent(arn.region))
      .replaceAll('{agentContextId}', encodeURIComponent(arn.agentContextId)),
  );
}

export interface AwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly expiration?: Date;
}
export type CredentialSource = () => Promise<AwsCredentials>;

/**
 * `host` is signed but not sent explicitly: fetch derives it from the URL (the same value), and the Fetch
 * standard lists it as a header a caller may not set.
 */
function withoutHost(headers: Readonly<Record<string, string>>): Record<string, string> {
  const copy: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) if (name.toLowerCase() !== 'host') copy[name] = value;
  return copy;
}

/**
 * A fetch that signs each request with SigV4. MCP's Streamable HTTP transport sends JSON-RPC as a string body,
 * which is what the signature covers; a streamed body cannot be signed and is refused.
 */
export function signingFetch(
  credentials: CredentialSource,
  region: string,
  service: string,
  base: FetchLike = fetch,
): FetchLike {
  const signer = new SignatureV4({ service, region, credentials, sha256: Sha256 });
  return async (input, init) => {
    const url = new URL(input);
    const body = init?.body;
    if (body !== undefined && body !== null && typeof body !== 'string') {
      throw new PlatformError('internal', 'A context request body must be a string to be signed.');
    }
    const headers: Record<string, string> = { host: url.host };
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const query: Record<string, string> = {};
    url.searchParams.forEach((value, name) => {
      query[name] = value;
    });
    const signed = await signer.sign({
      method: init?.method ?? 'GET',
      protocol: url.protocol,
      hostname: url.hostname,
      path: url.pathname,
      query,
      headers,
      ...(typeof body === 'string' ? { body } : {}),
    });
    return base(url, { ...init, headers: withoutHost(signed.headers) });
  };
}

/** Assumes a persona role and keeps its credentials until shortly before they expire. */
export function createPersonaCredentials(
  sts: STSClient,
  now: () => number,
): (roleArnValue: string, sessionName: string) => CredentialSource {
  const cache = new Map<string, AwsCredentials & { expiration: Date }>();
  return (roleArnValue, sessionName) => async () => {
    const hit = cache.get(roleArnValue);
    if (hit !== undefined && hit.expiration.getTime() - now() > 5 * 60_000) return hit;
    const response = await sts.send(
      new AssumeRoleCommand({ RoleArn: roleArnValue, RoleSessionName: sessionName, DurationSeconds: 900 }),
      { abortSignal: AbortSignal.timeout(5_000) },
    );
    const issued = response.Credentials;
    if (
      issued?.AccessKeyId === undefined ||
      issued.SecretAccessKey === undefined ||
      issued.SessionToken === undefined ||
      issued.Expiration === undefined
    ) {
      throw new PlatformError('internal', 'AssumeRole returned no credentials.');
    }
    const credentials = {
      accessKeyId: issued.AccessKeyId,
      secretAccessKey: issued.SecretAccessKey,
      sessionToken: issued.SessionToken,
      expiration: issued.Expiration,
    };
    cache.set(roleArnValue, credentials);
    return credentials;
  };
}

export interface AwsContextGraphOptions {
  readonly stage: StageName;
  readonly tenantId: TenantId;
  /** `AGENT_CONTEXT_MCP_URL`. */
  readonly urlTemplate: string;
  readonly region: string;
  readonly now: () => number;
}

export function createAwsContextGraph(options: AwsContextGraphOptions): ContextGraph {
  const personaCredentials = createPersonaCredentials(new STSClient({ region: options.region }), options.now);
  return {
    async open(request) {
      const arn = parseAgentContextArn(request.agentContextArn);
      const role = roleArn(arn.accountId, personaRoleName(options.stage, options.tenantId, request.persona));
      // RoleSessionName allows [\w+=,.@-] up to 64 characters; a run id is `run_` and a ULID.
      const sessionName = `bosun-agent-${request.runId}`.slice(0, 64);
      const transport = new StreamableHTTPClientTransport(contextMcpUrl(options.urlTemplate, arn), {
        fetch: signingFetch(personaCredentials(role, sessionName), arn.region, 'context'),
      });
      const client = new McpClient({
        transport,
        applicationName: 'bosun-agent-host',
        disableMcpInstrumentation: true,
      });
      try {
        await client.connect(false, { signal: request.signal });
        const listed = await client.listTools();
        return {
          tools: listed.filter((tool) => CONTEXT_TOOL_NAMES.has(tool.name)),
          close: () => client.disconnect(),
        };
      } catch (error) {
        await client.disconnect().catch(() => undefined);
        throw error;
      }
    },
  };
}
