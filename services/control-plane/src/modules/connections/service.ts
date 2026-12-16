import {
  type Connection,
  ConnectionSchema,
  type CreateConnectionResponseSchema,
  type Environment,
  isPlatformError,
  type JsonObject,
  type McpToolName,
  PlatformError,
  type TestConnectionResponseSchema,
  type ToolDescriptor,
} from '@bosun/contracts';
import { z } from 'zod';
import { intColumnOrNull, isoColumn, isoColumnOrNull, type Sql, stripNulls, textArray } from '../../db/db.ts';
import type { Deps } from '../../deps.ts';
import type { AuthContext } from '../../http/auth.ts';
import { recordAudit } from '../../lib/audit.ts';
import { newId } from '../../lib/ids.ts';
import type { RegisteredTarget } from '../../ports/aws.ts';
import { invalid, notFound, requireEnvironment } from '../common.ts';
import { lockEnvironment, writeDeploymentRecord } from '../workflows/deployment-record.ts';
import { connectorById, toolDescriptor } from './catalogue.ts';

const ConnectionRow = z.object({
  connection_id: z.string(),
  tenant_id: z.string(),
  environment: z.string(),
  connector: z.string(),
  type: z.string(),
  display_name: z.string(),
  target: z.string().nullable(),
  auth: z.string(),
  has_credential: z.boolean(),
  status: z.string(),
  tools: textArray,
  last_sync_at: isoColumnOrNull,
  object_count: intColumnOrNull,
  document_count: intColumnOrNull,
  created_at: isoColumn,
});
type ConnectionRow = z.infer<typeof ConnectionRow>;

const COLUMNS =
  'connection_id, tenant_id, environment, connector, type, display_name, target, auth, has_credential, status, ' +
  'tools, last_sync_at, object_count, document_count, created_at';

function toConnection(row: ConnectionRow): Connection {
  return ConnectionSchema.parse(
    stripNulls({
      connectionId: row.connection_id,
      tenantId: row.tenant_id,
      environment: row.environment,
      type: row.type,
      displayName: row.display_name,
      target: row.target,
      auth: row.auth,
      hasCredential: row.has_credential,
      status: row.status,
      tools: row.tools,
      lastSyncAt: row.last_sync_at,
      objectCount: row.object_count,
      documentCount: row.document_count,
      createdAt: row.created_at,
    }),
  );
}

/** The tools on the gateway of a tenant environment: those of its connected tool targets. */
export async function connectedTools(sql: Sql, environment: Environment): Promise<ToolDescriptor[]> {
  const rows = await sql.many(
    z.object({ tools: textArray }),
    `SELECT tools FROM connections WHERE environment = $1 AND type = 'tool_target' AND status = 'connected'`,
    [environment],
  );
  const names = new Set(rows.flatMap((row) => row.tools));
  return [...names].sort().flatMap((name) => {
    const descriptor = toolDescriptor(name);
    return descriptor === undefined ? [] : [descriptor];
  });
}

export class ConnectionsService {
  readonly #deps: Deps;

  constructor(deps: Deps) {
    this.#deps = deps;
  }

  async list(auth: AuthContext, environment: Environment | undefined): Promise<Connection[]> {
    const rows = await this.#deps.db.tenant(auth.tenant.tenantId, (sql) =>
      sql.many(
        ConnectionRow,
        `SELECT ${COLUMNS} FROM connections WHERE ($1::text IS NULL OR environment = $1) ORDER BY environment, connector`,
        [environment ?? null],
      ),
    );
    return rows.map(toConnection);
  }

  async tools(auth: AuthContext, environment: Environment): Promise<ToolDescriptor[]> {
    return this.#deps.db.tenant(auth.tenant.tenantId, (sql) => connectedTools(sql, environment));
  }

  /**
   * Connects a catalogue connector. A tool target is registered on the environment's gateway with its credential
   * provider; the credential itself goes from the provider (or the person's consent) to the vault, never here.
   */
  async create(
    auth: AuthContext,
    request: { environment: Environment; connector: string; displayName: string },
    signal: AbortSignal,
  ): Promise<z.input<typeof CreateConnectionResponseSchema>> {
    const connector = connectorById(request.connector);
    if (connector === undefined)
      throw invalid(`There is no connector "${request.connector}" in the catalogue.`);
    const tenantId = auth.tenant.tenantId;
    await this.#deps.db.tenant(tenantId, (sql) => requireEnvironment(sql, request.environment));
    let registered: RegisteredTarget | undefined;
    if (connector.type === 'tool_target' && connector.target !== undefined) {
      registered = await this.#deps.ports.gateway.registerTarget({
        tenantId,
        environment: request.environment,
        connector: connector.connector,
        target: connector.target,
        auth: connector.auth,
        signal,
      });
    }
    // Only a gateway target has a credential, and only once the vault holds it. The sources (`aws_iam`) are
    // reached with the platform's own role: no credential exists for them, and there is no consent to wait for.
    const hasCredential = registered?.hasCredential ?? false;
    const now = this.#deps.clock.now();
    const status = registered === undefined || registered.hasCredential ? 'connected' : 'pending';
    // A tool target is what the executor's deployment record maps to a connection; nothing else is in it.
    const changesRecord = connector.type === 'tool_target';
    const row = await this.#deps.db.tenant(tenantId, async (sql) => {
      if (changesRecord) await lockEnvironment(sql, request.environment);
      const counts = await sourceCounts(sql, connector.type);
      const saved = await sql.one(
        ConnectionRow,
        `INSERT INTO connections (tenant_id, connection_id, environment, connector, type, display_name, target, auth,
                                  has_credential, status, tools, credential_provider_arn, last_sync_at,
                                  object_count, document_count, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         ON CONFLICT (tenant_id, environment, connector) DO UPDATE
           SET display_name = EXCLUDED.display_name, has_credential = EXCLUDED.has_credential,
               status = EXCLUDED.status, tools = EXCLUDED.tools,
               credential_provider_arn = EXCLUDED.credential_provider_arn
         RETURNING ${COLUMNS}`,
        [
          tenantId,
          newId('con', now),
          request.environment,
          connector.connector,
          connector.type,
          request.displayName,
          connector.target ?? null,
          connector.auth,
          hasCredential,
          status,
          connector.tools,
          registered?.credentialProviderArn ?? null,
          connector.type === 'tool_target' ? null : now.toISOString(),
          counts.objectCount,
          counts.documentCount,
          auth.userId,
        ],
      );
      // Written before the commit and under the environment's lock, as a promotion writes it.
      const deploymentRecord = changesRecord
        ? await writeDeploymentRecord(sql, this.#deps, tenantId, request.environment, signal)
        : undefined;
      await recordAudit(sql, {
        tenantId,
        actor: auth.userId,
        action: 'connection.created',
        subject: saved.connection_id,
        details: {
          connector: connector.connector,
          environment: request.environment,
          ...(deploymentRecord === undefined ? {} : { deploymentRecord }),
        },
        at: now,
      });
      return saved;
    });
    return {
      connection: toConnection(row),
      ...(registered?.consentUrl === undefined ? {} : { consentUrl: registered.consentUrl }),
    };
  }

  /** Calls one read tool of the connection through the gateway and reports what came back. Nothing is stored. */
  async test(
    auth: AuthContext,
    connectionId: string,
    request: { tool: McpToolName; input: JsonObject },
    signal: AbortSignal,
  ): Promise<z.input<typeof TestConnectionResponseSchema>> {
    const row = await this.#deps.db.tenant(auth.tenant.tenantId, (sql) =>
      sql.maybe(ConnectionRow, `SELECT ${COLUMNS} FROM connections WHERE connection_id = $1`, [connectionId]),
    );
    if (row === undefined) throw notFound('The connection');
    const descriptor = toolDescriptor(request.tool);
    if (!row.tools.includes(request.tool) || descriptor === undefined) {
      throw invalid(`The connection has no tool "${request.tool}".`);
    }
    if (descriptor.risk !== 'read') throw invalid('Only read tools can be tested from here.');
    const connection = toConnection(row);
    const started = this.#deps.clock.now().getTime();
    try {
      const result = await this.#deps.ports.gateway.callReadTool({
        tenantId: auth.tenant.tenantId,
        environment: connection.environment,
        tool: request.tool,
        input: request.input,
        signal,
      });
      return { ok: true, latencyMs: this.#deps.clock.now().getTime() - started, result };
    } catch (error) {
      const platform = isPlatformError(error)
        ? error
        : new PlatformError('tool_failed', 'The gateway did not answer the test call.');
      return {
        ok: false,
        latencyMs: this.#deps.clock.now().getTime() - started,
        error: { code: platform.code, message: platform.message },
      };
    }
  }
}

/** Sizes of the tenant's context sources as the registry knows them. */
async function sourceCounts(
  sql: Sql,
  type: Connection['type'],
): Promise<{ objectCount: number | null; documentCount: number | null }> {
  if (type === 'document_source') {
    const { count } = await sql.one(
      z.object({ count: z.coerce.number() }),
      `SELECT count(*) AS count FROM context_documents WHERE placement <> 'withheld'`,
    );
    return { objectCount: null, documentCount: count };
  }
  if (type === 'structured_source') {
    const { count } = await sql.one(
      z.object({ count: z.coerce.number() }),
      `SELECT coalesce(max(cardinality(tables)), 0) AS count FROM personas`,
    );
    return { objectCount: count, documentCount: null };
  }
  return { objectCount: null, documentCount: null };
}
