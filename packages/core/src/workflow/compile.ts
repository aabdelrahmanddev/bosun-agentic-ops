import { NODE_TYPE_MAP } from './catalog';
import type { AgentPin, ExecutionPlan, PlanEdge, WorkflowDefinition, WorkflowPin } from './types';

/**
 * Compile a validated definition into an immutable ExecutionPlan: defaults applied, adjacency precomputed,
 * deterministic topological order, and agent / sub-workflow references pinned to exact published versions.
 * The engine interprets the plan; it never reads the editable draft.
 */
export function compileWorkflow(
  def: WorkflowDefinition,
  pins: { agents?: Record<string, AgentPin>; workflows?: Record<string, WorkflowPin> } = {},
): ExecutionPlan {
  const trigger = def.nodes.find((n) => NODE_TYPE_MAP[n.type]?.isTrigger);
  if (!trigger) throw new Error('cannot compile a workflow without a trigger');
  const incoming: Record<string, PlanEdge[]> = {};
  const outgoing: Record<string, PlanEdge[]> = {};
  for (const n of def.nodes) {
    incoming[n.id] = [];
    outgoing[n.id] = [];
  }
  for (const e of def.edges) {
    const pe: PlanEdge = { id: e.id, source: e.source, target: e.target, sourcePort: e.sourcePort ?? 'out' };
    outgoing[e.source].push(pe);
    incoming[e.target].push(pe);
  }
  // Stable topological order (ties broken by definition order).
  const indexOf = new Map(def.nodes.map((n, i) => [n.id, i]));
  const indeg = new Map(def.nodes.map((n) => [n.id, incoming[n.id].length]));
  const ready = def.nodes.filter((n) => indeg.get(n.id) === 0).map((n) => n.id);
  const order: string[] = [];
  while (ready.length) {
    ready.sort((a, b) => indexOf.get(a)! - indexOf.get(b)!);
    const id = ready.shift()!;
    order.push(id);
    for (const e of outgoing[id]) {
      indeg.set(e.target, indeg.get(e.target)! - 1);
      if (indeg.get(e.target) === 0) ready.push(e.target);
    }
  }
  const nodes: ExecutionPlan['nodes'] = {};
  for (const n of def.nodes) {
    const spec = NODE_TYPE_MAP[n.type];
    nodes[n.id] = {
      id: n.id,
      type: n.type,
      name: n.name,
      config: n.config,
      retry: n.retry ?? { maxAttempts: spec?.sideEffects ? 3 : 1, backoffMs: 2_000 },
      timeoutMs: n.timeoutMs ?? spec?.defaultTimeoutMs ?? 120_000,
      onError: n.onError ?? 'fail',
    };
  }
  return {
    schemaVersion: 1,
    triggerId: trigger.id,
    triggerType: trigger.type,
    nodes,
    incoming,
    outgoing,
    order,
    variables: def.variables ?? {},
    pins: { agents: pins.agents ?? {}, workflows: pins.workflows ?? {} },
  };
}
