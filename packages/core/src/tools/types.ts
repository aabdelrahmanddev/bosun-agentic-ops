import type { JsonSchema } from '../jsonschema';
import type { Attribution } from '../model/types';
import type { PolicyDecision } from '../policy';

export type ActionRisk = 'read' | 'write' | 'destructive';

/**
 * Where an action can send data when the destination is chosen at run time (by a workflow template or a model),
 * as opposed to the fixed system behind the connection (the TMS, the CRM), which is reviewed when the connection
 * is created. The tool gateway checks these destinations against the tenant's egress rules (ADR-0036).
 */
export type EgressChannel = 'email' | 'chat' | 'http';
export interface EgressSpec {
  channel: EgressChannel;
  /** input fields that hold destinations (email: to/cc, chat: channel); http derives the host from config.baseUrl + path */
  fields?: string[];
}

export interface ActionSpec {
  id: string;
  name: string;
  description: string;
  risk: ActionRisk;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  timeoutMs?: number;
  egress?: EgressSpec;
}

/** Versioned connector definition in the platform-owned registry (no credentials, no tenant data). */
export interface ConnectorSpec {
  id: string;
  name: string;
  version: string;
  category: string;
  description: string;
  auth: { type: 'api_key' | 'oauth2' | 'none'; fields: string[] };
  egressHosts?: string[];
  actions: ActionSpec[];
}

export interface ToolPrincipal {
  type: 'User' | 'Agent' | 'WorkflowRun';
  id: string;
  tenantId: string;
  /** human-readable label for audit and approval screens */
  label: string;
  attrs: Record<string, unknown>;
}

export interface ToolCall {
  tenantId: string;
  principal: ToolPrincipal;
  /** "<connection name>.<action id>", e.g. "tms.update_shipment" */
  toolRef: string;
  input: Record<string, unknown>;
  idempotencyKey: string;
  attribution: Attribution;
  correlationId?: string;
  /** set when executing an action a human already approved */
  approvalId?: string;
  /** extra policy context, e.g. { runSource: "webhook" } */
  context?: Record<string, unknown>;
  /** text shown to approvers if the call needs approval */
  rationale?: string;
}

export type ToolResult =
  | { status: 'ok'; output: unknown; invocationId: string; replayed: boolean; decision: PolicyDecision }
  | { status: 'pending_approval'; approvalId: string; decision: PolicyDecision }
  | { status: 'denied'; reason: string; decision?: PolicyDecision; code?: 'EGRESS_DENIED' }
  | { status: 'error'; code: string; message: string; retryable: boolean };

export interface ResolvedTool {
  connection: { id: string; name: string; connectorId: string; secretRef: string | null; config: Record<string, unknown> };
  connector: ConnectorSpec;
  action: ActionSpec;
}

export class ConnectorError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly code = 'CONNECTOR_ERROR',
  ) {
    super(message);
    this.name = 'ConnectorError';
  }
}
