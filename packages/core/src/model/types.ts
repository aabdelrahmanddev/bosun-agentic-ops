export type ModelTier = 'small' | 'large';

export interface ToolSpecForModel {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type MessagePart =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; id: string; content: unknown; isError?: boolean };

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: MessagePart[];
}

/** Every model call carries its full cost attribution chain. */
export interface Attribution {
  workspaceId?: string | null;
  userId?: string | null;
  agentId?: string | null;
  workflowId?: string | null;
  runId?: string | null;
  nodeId?: string | null;
}

export interface ModelRequest {
  tenantId: string;
  task: 'agent' | 'extract' | 'classify' | 'generate';
  tier: ModelTier;
  /** explicit model; must still be allowed for the tenant */
  modelId?: string;
  system: string;
  messages: ChatMessage[];
  tools?: ToolSpecForModel[];
  responseSchema?: Record<string, unknown>;
  maxOutputTokens?: number;
  temperature?: number;
  attribution: Attribution;
  /** free-form hints (agent name, scenario) used by tracing and by the offline demo model */
  metadata?: Record<string, unknown>;
}

export interface ProviderResult {
  text: string;
  toolCalls: Array<{ id: string; name: string; input: unknown }>;
  stopReason: 'end' | 'tool_use' | 'max_tokens';
  usage: { inputTokens: number; outputTokens: number };
}

export interface ModelResponse extends ProviderResult {
  modelId: string;
  provider: string;
  costUsd: number;
  latencyMs: number;
  fallbackUsed: boolean;
  attempts: Array<{ modelId: string; error?: string; skipped?: string }>;
  json?: unknown;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly kind: 'throttled' | 'unavailable' | 'timeout' | 'invalid_request' | 'auth',
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** Adapter interface. Bedrock (Converse), Bedrock Gateway (when GA), OpenAI-compatible endpoints and the offline demo model implement it. */
export interface ModelProvider {
  readonly id: string;
  /** `signal` is aborted when the gateway gives up on the call (timeout); providers must pass it to their transport. */
  invoke(modelId: string, req: ModelRequest, opts?: { signal?: AbortSignal }): Promise<ProviderResult>;
}

export interface ModelCatalogEntry {
  id: string;
  provider: string;
  tier: ModelTier;
  family: string;
  /** USD per million tokens. Configuration, not authoritative pricing. */
  inputPerMTok: number;
  outputPerMTok: number;
}

export interface RoutingPolicy {
  /** if set, only these model ids may be used by the tenant */
  allowedModels?: string[];
  /** preferred order per tier; the gateway falls back along this list */
  preferred?: Partial<Record<ModelTier, string[]>>;
}
