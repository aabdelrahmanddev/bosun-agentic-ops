/**
 * Workflow definition model. This JSON document is the product abstraction the visual editor edits.
 * It is versioned, validated and compiled into an ExecutionPlan; it never contains credentials.
 */
export interface WorkflowNode {
  id: string;
  type: string;
  name: string;
  config: Record<string, unknown>;
  position?: { x: number; y: number };
  retry?: { maxAttempts: number; backoffMs: number };
  timeoutMs?: number;
  /** fail: stop the run · continue: record the error and carry on · route: follow the node's "error" port */
  onError?: 'fail' | 'continue' | 'route';
  notes?: string;
}

export interface WorkflowEdge {
  id: string;
  source: string;
  target: string;
  /** Output port on the source node; defaults to "out". */
  sourcePort?: string;
}

export interface WorkflowDefinition {
  schemaVersion: 1;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  variables?: Record<string, unknown>;
}

export interface ValidationIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
}

export interface AgentPin {
  agentId: string;
  agentVersionId: string;
  version: number;
}

export interface WorkflowPin {
  workflowId: string;
  workflowVersionId: string;
  version: number;
}

export interface PlanNode {
  id: string;
  type: string;
  name: string;
  config: Record<string, unknown>;
  retry: { maxAttempts: number; backoffMs: number };
  timeoutMs: number;
  onError: 'fail' | 'continue' | 'route';
}

export interface PlanEdge {
  id: string;
  source: string;
  target: string;
  sourcePort: string;
}

/** Immutable, executable form of one published workflow version. Runs reference the version, never the draft. */
export interface ExecutionPlan {
  schemaVersion: 1;
  triggerId: string;
  triggerType: string;
  nodes: Record<string, PlanNode>;
  incoming: Record<string, PlanEdge[]>;
  outgoing: Record<string, PlanEdge[]>;
  order: string[];
  variables: Record<string, unknown>;
  pins: { agents: Record<string, AgentPin>; workflows: Record<string, WorkflowPin> };
}

export type NodeStatus = 'pending' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'skipped';

export interface NodeState {
  status: NodeStatus;
  port?: string;
  attempt: number;
  output?: unknown;
  error?: { code: string; message: string };
  startedAt?: string;
  completedAt?: string;
  resumeAt?: string;
}

export type RunStatus = 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled';
