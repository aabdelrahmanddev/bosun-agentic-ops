import { z } from 'zod';
import { NODE_TYPE_MAP, portsFor } from './catalog';
import { analyseExpressions } from './expressions';
import type { ValidationIssue, ValidationResult, WorkflowDefinition } from './types';

const NODE_ID_RE = /^[a-z][a-z0-9_]{0,40}$/;

export const WorkflowDefinitionSchema = z.object({
  schemaVersion: z.literal(1),
  nodes: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      name: z.string().min(1).max(120),
      config: z.record(z.string(), z.unknown()),
      position: z.object({ x: z.number(), y: z.number() }).optional(),
      retry: z.object({ maxAttempts: z.number().int().min(1).max(10), backoffMs: z.number().int().min(0).max(3_600_000) }).optional(),
      timeoutMs: z.number().int().min(100).max(30 * 24 * 3_600_000).optional(),
      onError: z.enum(['fail', 'continue', 'route']).optional(),
      notes: z.string().optional(),
    }),
  ),
  edges: z.array(z.object({ id: z.string(), source: z.string(), target: z.string(), sourcePort: z.string().optional() })),
  variables: z.record(z.string(), z.unknown()).optional(),
});

export interface ValidateOptions {
  disabledNodeTypes?: string[];
  maxNodes?: number;
}

/**
 * Structural and semantic validation. Runs on every save (warnings shown in the editor)
 * and is a hard gate on publish. Cross-entity checks (does the agent exist, is it published)
 * are done by the API layer because they need tenant data.
 */
export function validateWorkflow(input: unknown, opts: ValidateOptions = {}): ValidationResult {
  const parsed = WorkflowDefinitionSchema.safeParse(input);
  if (!parsed.success) {
    return {
      valid: false,
      issues: parsed.error.issues.map((i) => ({ severity: 'error', code: 'SCHEMA', message: `${i.path.join('.')}: ${i.message}` })),
    };
  }
  const def = parsed.data as WorkflowDefinition;
  const issues: ValidationIssue[] = [];
  const err = (code: string, message: string, extra: Partial<ValidationIssue> = {}) => issues.push({ severity: 'error', code, message, ...extra });
  const warn = (code: string, message: string, extra: Partial<ValidationIssue> = {}) => issues.push({ severity: 'warning', code, message, ...extra });

  if (opts.maxNodes && def.nodes.length > opts.maxNodes) err('TOO_MANY_NODES', `Workflow has ${def.nodes.length} nodes; plan limit is ${opts.maxNodes}`);

  const nodes = new Map<string, (typeof def.nodes)[number]>();
  for (const n of def.nodes) {
    if (!NODE_ID_RE.test(n.id)) err('BAD_NODE_ID', `Node id "${n.id}" must be lower_snake_case`, { nodeId: n.id });
    if (nodes.has(n.id)) err('DUPLICATE_NODE', `Duplicate node id "${n.id}"`, { nodeId: n.id });
    nodes.set(n.id, n);
    const spec = NODE_TYPE_MAP[n.type];
    if (!spec) {
      err('UNKNOWN_NODE_TYPE', `Unknown node type "${n.type}"`, { nodeId: n.id });
      continue;
    }
    if (opts.disabledNodeTypes?.includes(n.type)) err('NODE_TYPE_DISABLED', `Node type "${n.type}" is disabled for this tenant`, { nodeId: n.id });
    const cfg = spec.schema.safeParse(n.config);
    if (!cfg.success) {
      for (const i of cfg.error.issues) err('BAD_CONFIG', `${n.name}: ${i.path.join('.') || 'config'} ${i.message}`, { nodeId: n.id });
    }
    const ex = analyseExpressions(n.config);
    for (const e of ex.errors) err('BAD_EXPRESSION', `${n.name}: ${e}`, { nodeId: n.id });
  }

  const triggers = def.nodes.filter((n) => NODE_TYPE_MAP[n.type]?.isTrigger);
  if (triggers.length === 0) err('NO_TRIGGER', 'Workflow needs exactly one trigger node');
  if (triggers.length > 1) err('MULTIPLE_TRIGGERS', `Workflow has ${triggers.length} triggers; exactly one is allowed`);

  const incoming = new Map<string, string[]>();
  const outgoing = new Map<string, string[]>();
  const edgeIds = new Set<string>();
  const edgeKeys = new Set<string>();
  for (const e of def.edges) {
    if (edgeIds.has(e.id)) err('DUPLICATE_EDGE', `Duplicate edge id "${e.id}"`, { edgeId: e.id });
    edgeIds.add(e.id);
    const src = nodes.get(e.source);
    const tgt = nodes.get(e.target);
    if (!src || !tgt) {
      err('DANGLING_EDGE', `Edge ${e.id} connects unknown node(s)`, { edgeId: e.id });
      continue;
    }
    if (e.source === e.target) err('SELF_LOOP', `Node "${src.name}" connects to itself`, { nodeId: src.id, edgeId: e.id });
    if (NODE_TYPE_MAP[tgt.type]?.isTrigger) err('EDGE_INTO_TRIGGER', `Trigger "${tgt.name}" cannot have incoming edges`, { nodeId: tgt.id, edgeId: e.id });
    const port = e.sourcePort ?? 'out';
    const ports = portsFor(src.type, src.config, src.onError);
    if (NODE_TYPE_MAP[src.type] && !ports.includes(port)) {
      err('BAD_PORT', `"${src.name}" has no output port "${port}" (ports: ${ports.join(', ') || 'none'})`, { nodeId: src.id, edgeId: e.id });
    }
    const key = `${e.source}:${port}->${e.target}`;
    if (edgeKeys.has(key)) warn('DUPLICATE_CONNECTION', `Duplicate connection ${key}`, { edgeId: e.id });
    edgeKeys.add(key);
    incoming.set(e.target, [...(incoming.get(e.target) ?? []), e.source]);
    outgoing.set(e.source, [...(outgoing.get(e.source) ?? []), e.target]);
  }

  // Cycle detection (Kahn). Loops are expressed with logic.loop over a sub-workflow, never as graph cycles,
  // which keeps every run finite and every node execution addressable for checkpoints and replay.
  const indeg = new Map<string, number>([...nodes.keys()].map((id) => [id, 0]));
  for (const [t, srcs] of incoming) indeg.set(t, (indeg.get(t) ?? 0) + srcs.length);
  const queue = [...indeg.entries()].filter(([, d]) => d === 0).map(([id]) => id);
  let visited = 0;
  while (queue.length) {
    const id = queue.shift()!;
    visited++;
    for (const t of outgoing.get(id) ?? []) {
      indeg.set(t, indeg.get(t)! - 1);
      if (indeg.get(t) === 0) queue.push(t);
    }
  }
  if (visited < nodes.size) {
    const cyclic = [...indeg.entries()].filter(([, d]) => d > 0).map(([id]) => id);
    err('CYCLE', `Workflow graph contains a cycle through: ${cyclic.join(', ')}. Use a "For each" node for loops.`);
  }

  // Reachability from the trigger.
  if (triggers.length === 1) {
    const seen = new Set<string>([triggers[0].id]);
    const stack = [triggers[0].id];
    while (stack.length) for (const t of outgoing.get(stack.pop()!) ?? []) if (!seen.has(t)) (seen.add(t), stack.push(t));
    for (const n of def.nodes) if (!seen.has(n.id)) err('UNREACHABLE', `"${n.name}" is not reachable from the trigger`, { nodeId: n.id });
  }

  // Expression references must point at upstream nodes (their output exists when this node runs).
  const ancestors = (id: string): Set<string> => {
    const out = new Set<string>();
    const stack = [...(incoming.get(id) ?? [])];
    while (stack.length) {
      const s = stack.pop()!;
      if (out.has(s)) continue;
      out.add(s);
      stack.push(...(incoming.get(s) ?? []));
    }
    return out;
  };
  for (const n of def.nodes) {
    const { nodeRefs } = analyseExpressions(n.config);
    if (!nodeRefs.length) continue;
    const anc = ancestors(n.id);
    for (const ref of nodeRefs) {
      if (!nodes.has(ref)) err('INVALID_REFERENCE', `"${n.name}" references unknown node "${ref}"`, { nodeId: n.id });
      else if (!anc.has(ref)) err('INVALID_REFERENCE', `"${n.name}" references "${ref}", which is not upstream`, { nodeId: n.id });
    }
  }

  // Unconnected branch ports are legal (that branch ends the run) but usually a mistake.
  for (const n of def.nodes) {
    const spec = NODE_TYPE_MAP[n.type];
    if (!spec) continue;
    const ports = spec.ports(n.config);
    if (ports.length > 1) {
      const used = new Set(def.edges.filter((e) => e.source === n.id).map((e) => e.sourcePort ?? 'out'));
      for (const p of ports) if (!used.has(p) && p !== 'default') warn('UNCONNECTED_PORT', `"${n.name}" port "${p}" is not connected`, { nodeId: n.id });
    }
  }

  return { valid: !issues.some((i) => i.severity === 'error'), issues };
}
