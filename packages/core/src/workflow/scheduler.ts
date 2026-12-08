import type { ExecutionPlan, NodeState, PlanEdge } from './types';

/**
 * Pure scheduling logic over persisted node states (dead-path elimination semantics):
 *  - an edge is LIVE when its source finished on that edge's port, DEAD when the source was skipped or
 *    finished on another port, PENDING otherwise;
 *  - a node is READY when all incoming edges are resolved and at least one is live (so a node after a
 *    branch acts as a join), and is SKIPPED when every incoming edge is dead.
 * Because this is a pure function of persisted state, any worker can resume any run after a crash.
 */
export type EdgeState = 'live' | 'dead' | 'pending';

export function edgeState(edge: PlanEdge, states: Record<string, NodeState>): EdgeState {
  const src = states[edge.source];
  if (!src) return 'pending';
  switch (src.status) {
    case 'pending':
    case 'running':
    case 'waiting':
      return 'pending';
    case 'skipped':
      return 'dead';
    case 'succeeded':
    case 'failed':
      return src.port === edge.sourcePort ? 'live' : 'dead';
  }
}

export interface GraphStep {
  /** pending nodes whose inputs are complete */
  ready: string[];
  /** nodes found to be on dead paths in this evaluation (caller persists them as skipped) */
  skipped: string[];
  /** nodes found in "running" state: a previous worker died mid-node, re-execute with the same idempotency key */
  interrupted: string[];
  /** nodes parked on an external event (approval, timer, child run) */
  waiting: string[];
  /** true when every node is terminal */
  complete: boolean;
}

export function evaluateGraph(plan: ExecutionPlan, current: Record<string, NodeState>): GraphStep {
  const states: Record<string, NodeState> = { ...current };
  const skipped: string[] = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of plan.order) {
      if (id === plan.triggerId) continue;
      if ((states[id]?.status ?? 'pending') !== 'pending') continue;
      const inc = plan.incoming[id] ?? [];
      if (inc.length === 0) continue;
      const es = inc.map((e) => edgeState(e, states));
      if (es.every((s) => s === 'dead')) {
        states[id] = { status: 'skipped', attempt: 0 };
        skipped.push(id);
        changed = true;
      }
    }
  }
  const ready: string[] = [];
  const interrupted: string[] = [];
  const waiting: string[] = [];
  let complete = true;
  for (const id of plan.order) {
    const st = states[id]?.status ?? 'pending';
    if (st === 'running') interrupted.push(id);
    if (st === 'waiting') waiting.push(id);
    if (st === 'pending' || st === 'running' || st === 'waiting') complete = false;
    if (st !== 'pending' || id === plan.triggerId) continue;
    const es = (plan.incoming[id] ?? []).map((e) => edgeState(e, states));
    if (es.length && es.every((s) => s !== 'pending') && es.some((s) => s === 'live')) ready.push(id);
  }
  return { ready, skipped, interrupted, waiting, complete };
}

/** Exponential backoff with full jitter (AWS Builders' Library guidance), capped. */
export function retryDelayMs(baseMs: number, attempt: number, rand: () => number = Math.random, capMs = 300_000): number {
  const exp = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp / 2 + rand() * (exp / 2));
}
