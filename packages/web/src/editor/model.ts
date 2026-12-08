import type { Edge, Node } from '@xyflow/react';

export interface FieldSpec {
  key: string;
  label: string;
  kind: 'text' | 'textarea' | 'number' | 'boolean' | 'select' | 'json' | 'expression' | 'agent' | 'workflow' | 'connection' | 'action' | 'role' | 'list';
  required?: boolean;
  options?: string[];
  help?: string;
}
export interface NodeTypeInfo {
  type: string;
  category: string;
  label: string;
  description: string;
  fields: FieldSpec[];
  sideEffects: boolean;
  isTrigger: boolean;
  staticPorts: string[] | null;
}
export interface WfNode {
  id: string;
  type: string;
  name: string;
  config: Record<string, unknown>;
  position?: { x: number; y: number };
  retry?: { maxAttempts: number; backoffMs: number };
  timeoutMs?: number;
  onError?: 'fail' | 'continue' | 'route';
}
export interface WfEdge {
  id: string;
  source: string;
  target: string;
  sourcePort?: string;
}
export interface WfDefinition {
  schemaVersion: 1;
  nodes: WfNode[];
  edges: WfEdge[];
  variables?: Record<string, unknown>;
}
export interface Issue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
}

export interface NodeData extends Record<string, unknown> {
  node: WfNode;
  spec?: NodeTypeInfo;
  status?: string;
  issues?: Issue[];
}
export type RFNode = Node<NodeData, 'wf'>;

export const CATEGORY_COLORS: Record<string, string> = {
  trigger: '#2f6fab',
  logic: '#5d6878',
  ai: '#6b4fbb',
  integration: '#1e7b4f',
  human: '#a86400',
  flow: '#3e6f86',
  data: '#8a5a2b',
};

export function portsOf(node: WfNode, spec?: NodeTypeInfo): string[] {
  let ports: string[];
  if (!spec) ports = ['out'];
  else if (spec.staticPorts) ports = spec.staticPorts;
  else ports = [...(((node.config.cases as string[]) ?? []).filter(Boolean)), 'default'];
  return node.onError === 'route' ? [...ports, 'error'] : ports;
}

export function toFlow(def: WfDefinition, catalog: Record<string, NodeTypeInfo>): { nodes: RFNode[]; edges: Edge[] } {
  return {
    nodes: def.nodes.map((n, i) => ({
      id: n.id,
      type: 'wf',
      position: n.position ?? { x: 80 + i * 240, y: 160 },
      data: { node: n, spec: catalog[n.type] },
    })),
    edges: def.edges.map((e) => toEdge(e)),
  };
}

export function toEdge(e: WfEdge): Edge {
  const port = e.sourcePort ?? 'out';
  return {
    id: e.id,
    source: e.source,
    target: e.target,
    sourceHandle: port,
    label: port === 'out' ? undefined : port,
    labelStyle: { fontSize: 10, fill: '#5d6878' },
    labelBgStyle: { fill: '#fff' },
    style: port === 'error' ? { stroke: '#b3261e' } : port === 'false' || port === 'invalid' || port === 'rejected' ? { stroke: '#a86400' } : undefined,
  };
}

export function fromFlow(nodes: RFNode[], edges: Edge[], variables?: Record<string, unknown>): WfDefinition {
  return {
    schemaVersion: 1,
    nodes: nodes.map((n) => ({ ...n.data.node, position: { x: Math.round(n.position.x), y: Math.round(n.position.y) } })),
    edges: edges.map((e) => ({ id: e.id, source: e.source, target: e.target, sourcePort: e.sourceHandle && e.sourceHandle !== 'out' ? e.sourceHandle : undefined })),
    ...(variables && Object.keys(variables).length ? { variables } : {}),
  };
}

export function newNodeId(type: string, existing: Set<string>): string {
  const base = type.split('.').pop()!.replace(/[^a-z0-9]+/g, '_');
  let i = 1;
  while (existing.has(`${base}_${i}`)) i++;
  return `${base}_${i}`;
}

/** One-line summary of a node's configuration shown on the canvas. */
export function summary(n: WfNode, lookups: { agents: Record<string, string>; workflows: Record<string, string> }): string {
  const c = n.config ?? {};
  switch (n.type) {
    case 'integration.action':
      return `${c.connection ?? '?'}.${c.action ?? '?'}`;
    case 'integration.http':
      return `${c.method ?? 'GET'} ${c.path ?? ''}`;
    case 'ai.agent':
      return lookups.agents[c.agentId as string] ?? 'choose an agent';
    case 'flow.subworkflow':
    case 'logic.loop':
      return lookups.workflows[c.workflowId as string] ?? 'choose a workflow';
    case 'logic.condition':
      return `${String(c.left ?? '')} ${c.operator ?? ''} ${String(c.right ?? '')}`.slice(0, 60);
    case 'logic.validate':
      return `${((c.rules as unknown[]) ?? []).length} rule(s)`;
    case 'ai.classify':
      return ((c.labels as string[]) ?? []).join(' · ');
    case 'human.approval':
      return String(c.title ?? '').slice(0, 60);
    case 'flow.wait':
      return `${Math.round(Number(c.durationMs ?? 0) / 60000)} min`;
    default:
      return '';
  }
}
