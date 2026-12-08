import { z } from 'zod';

/**
 * Agent definition: what a tenant configures. Owned by the control plane (source of truth), versioned,
 * immutable once published. The harness (runtime) interprets it; it is not tied to any agent framework.
 */
export const AgentSpecSchema = z.object({
  name: z.string().min(1).max(80),
  description: z.string().max(800).default(''),
  instructions: z.string().min(1).max(20_000),
  model: z
    .object({
      tier: z.enum(['small', 'large']).default('small'),
      modelId: z.string().optional(),
      temperature: z.number().min(0).max(1).default(0.2),
    })
    .default({ tier: 'small', temperature: 0.2 }),
  /** tool references "<connection>.<action>", e.g. "tms.get_shipment" */
  tools: z.array(z.string().regex(/^[a-z0-9_-]+\.[a-z0-9_]+$/)).default([]),
  /** published workflows exposed to the agent as tools (started asynchronously, recursion-guarded) */
  workflowTools: z.array(z.string()).default([]),
  /** other agents callable as tools (delegation) */
  subAgents: z.array(z.string()).default([]),
  knowledge: z
    .object({
      enabled: z.boolean().default(false),
      topK: z.number().int().min(1).max(10).default(3),
      required: z.boolean().default(false),
      tags: z.array(z.string()).default([]),
    })
    .default({ enabled: false, topK: 3, required: false, tags: [] }),
  memory: z.object({ mode: z.enum(['none', 'run']).default('none') }).default({ mode: 'none' }),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  limits: z
    .object({
      maxIterations: z.number().int().min(1).max(20).default(6),
      maxToolCalls: z.number().int().min(0).max(50).default(10),
      maxTokens: z.number().int().min(500).max(400_000).default(40_000),
      timeoutMs: z.number().int().min(1_000).max(900_000).default(120_000),
    })
    .default({ maxIterations: 6, maxToolCalls: 10, maxTokens: 40_000, timeoutMs: 120_000 }),
});

export type AgentSpec = z.infer<typeof AgentSpecSchema>;

export interface ContextSnippet {
  id: string;
  title: string;
  text: string;
  source: string;
  score: number;
}

export interface AgentToolDescriptor {
  /** name shown to the model (provider-safe) */
  modelName: string;
  /** platform reference, e.g. "tms.get_shipment", "workflow:<id>", "agent:<id>" */
  toolRef: string;
  kind: 'connector' | 'workflow' | 'agent';
  description: string;
  inputSchema: Record<string, unknown>;
  risk?: string;
}

export type AgentStep =
  | { kind: 'context'; at: number; count: number; sources: string[]; degraded?: boolean; error?: string }
  | {
      kind: 'model';
      at: number;
      iteration: number;
      modelId: string;
      fallbackUsed: boolean;
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
      latencyMs: number;
      text?: string;
      toolCalls: Array<{ name: string; input: unknown }>;
    }
  | { kind: 'tool'; at: number; iteration: number; toolRef: string; input: unknown; status: string; detail?: unknown }
  | { kind: 'guardrail'; at: number; message: string }
  | { kind: 'final'; at: number; output: unknown };

export interface AgentRunResult {
  status: 'completed' | 'failed' | 'budget_exceeded';
  output?: unknown;
  error?: { code: string; message: string; retryable: boolean };
  steps: AgentStep[];
  usage: { inputTokens: number; outputTokens: number; costUsd: number; modelCalls: number; toolCalls: number };
  pendingApprovals: string[];
  deniedActions: Array<{ toolRef: string; reason: string }>;
  contextDegraded: boolean;
}
