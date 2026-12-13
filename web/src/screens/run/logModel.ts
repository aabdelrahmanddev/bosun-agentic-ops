import type {
  PolicyDecisionRecord,
  PolicyRecord,
  PolicyVariant,
  RunEvent,
  RunEventOf,
} from '@bosun/contracts';
import { formatCost, formatDurationMs, roleLabel, toolLabel } from '../../ui/format.ts';
import type { LogTone } from '../../ui/LogLine.tsx';
import { plainRule } from '../govern/plain.ts';

/** A policy decision on one tool call, with everything the card shows. */
export interface DecisionItem {
  type: 'decision';
  seq: number;
  time: string;
  effect: 'allowed' | 'blocked';
  tool: string;
  stepId: string;
  itemKey: string | undefined;
  /** Who made the call, in words. */
  caller: string;
  /** What happened at the target, in words. */
  outcome: string;
  /** The outcome is not established, or the write is only reserved: worth a second look. */
  uncertain: boolean;
  latencyMs: number;
  /**
   * The rule in one plain sentence: the determining policy's reading, or what the enforcement point named.
   * `undefined` while neither is known (an allowed call, before its decision record arrives).
   */
  rule: string | undefined;
  /** Why the rule applied to this call: "Run total €540.00 would exceed €500.00." */
  reason: string | undefined;
  /** The exact policy, for the drawer. */
  policy: PolicyRecord | undefined;
}

export interface ApprovalItem {
  type: 'approval';
  seq: number;
  time: string;
  approvalId: string;
  stepId: string;
  role: string;
  expiresAt: string;
  /** `waiting` until a later event decides or expires it. */
  state: 'waiting' | 'approved' | 'rejected' | 'expired';
}

export interface LineItem {
  type: 'line';
  seq: number;
  time: string;
  tone: LogTone;
  title: string;
  detail: string | undefined;
}

export type LogItem = DecisionItem | ApprovalItem | LineItem;

export interface LogSources {
  decisions: readonly PolicyDecisionRecord[];
  policies: readonly PolicyRecord[];
  variants: readonly PolicyVariant[];
  /** The name to show for a user id. */
  personName: (id: string) => string;
}

const CALLER: Record<RunEventOf<'tool.called'>['lane'], string> = {
  agent: 'Called by the agent',
  step: 'Called by a deterministic step',
  approved: 'Called with a person’s approval',
};

const OUTCOME: Record<RunEventOf<'tool.called'>['outcome'], string> = {
  succeeded: 'The system did it.',
  failed: 'The system refused the call. Nothing changed.',
  replayed: 'Already done: the recorded result was used and the system was not called again.',
  unknown: 'No answer came back. Whether it happened is not known yet; it will not be retried blind.',
  not_called: 'The system was not called.',
};

const STEP_KIND = {
  agent: 'an agent proposes',
  tool: 'a deterministic call',
  rule: 'a deterministic rule',
  approval: 'a person decides',
} as const;

const PARK_REASON = {
  approval: 'The run is waiting for a person to approve.',
  model_unavailable: 'The run is waiting: the model is not available.',
  context_unavailable: 'The run is waiting: the context graph is not available.',
  operator: 'The run is waiting for an operator.',
} as const;

const joinKey = (stepId: string, tool: string, lane: string, effect: 'allow' | 'deny') =>
  `${stepId}|${tool}|${lane}|${effect}`;

/**
 * Pairs each tool call with its decision record. A record that carries `seq` names its `tool.called` event
 * exactly. One without it (an engine record not yet matched) names the step, tool, lane and effect but not the
 * call, so the nth unpaired call of a kind takes the nth such record of that kind, in time order.
 */
function pairDecisions(
  calls: readonly RunEventOf<'tool.called'>[],
  records: readonly PolicyDecisionRecord[],
): Map<number, PolicyDecisionRecord> {
  const paired = new Map<number, PolicyDecisionRecord>();
  const callSeqs = new Set(calls.map((call) => call.seq));
  const queues = new Map<string, PolicyDecisionRecord[]>();
  for (const record of [...records].sort((a, b) => a.decidedAt.localeCompare(b.decidedAt))) {
    if (record.seq !== undefined && callSeqs.has(record.seq)) {
      paired.set(record.seq, record);
      continue;
    }
    if (record.seq === undefined) {
      const key = joinKey(record.stepId, record.tool, record.lane, record.effect);
      queues.set(key, [...(queues.get(key) ?? []), record]);
    }
  }
  for (const call of calls) {
    if (paired.has(call.seq)) {
      continue;
    }
    const key = joinKey(call.stepId, call.tool, call.lane, call.decision === 'allowed' ? 'allow' : 'deny');
    const record = queues.get(key)?.shift();
    if (record !== undefined) {
      paired.set(call.seq, record);
    }
  }
  return paired;
}

/** What an interceptor check refused, in words. The check names come from the enforcement point. */
const INTERCEPTOR_CHECK: Record<string, string> = {
  'ledger.limit_exceeded': 'A limit of this workflow version, counted by the gateway, would be exceeded.',
  'ledger.idempotency_conflict': 'The same write was already made with different values.',
  'approval.missing': 'This call needs a person’s approval first.',
};

/**
 * The determining policy of a denial as the enforcement point named it, in words: a pack policy by its plain
 * sentence, an interceptor check by what it refuses. `undefined` when nothing usable was named.
 */
function namedRule(
  names: readonly string[],
  sources: LogSources,
  policyById: ReadonlyMap<string, PolicyRecord>,
): { rule: string; policy: PolicyRecord | undefined } | undefined {
  for (const name of names) {
    const policy =
      policyById.get(name) ?? sources.policies.find((candidate) => candidate.provenance.variantId === name);
    if (policy !== undefined) {
      return { rule: plainRule(policy, sources.variants), policy };
    }
    const variant = sources.variants.find((candidate) => candidate.variantId === name);
    if (variant !== undefined) {
      return { rule: variant.summary, policy: undefined };
    }
    if (name.startsWith('interceptor:')) {
      const check = name.slice('interceptor:'.length);
      return {
        rule:
          INTERCEPTOR_CHECK[check] ??
          (check.startsWith('approval.')
            ? 'The approval does not cover this exact call.'
            : `Stopped at the gateway before the system was called (${check}).`),
        policy: undefined,
      };
    }
  }
  return undefined;
}

function line(event: RunEvent, tone: LogTone, title: string, detail?: string): LineItem {
  return { type: 'line', seq: event.seq, time: event.time, tone, title, detail };
}

const withItem = (stepId: string, itemKey: string | undefined) =>
  itemKey === undefined ? stepId : `${stepId} · ${itemKey}`;

/** The run log as the screen shows it: one item per event, in sequence order, decisions joined to their policy. */
export function buildLog(events: readonly RunEvent[], sources: LogSources): LogItem[] {
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  const paired = pairDecisions(
    ordered.filter((event) => event.type === 'tool.called'),
    sources.decisions,
  );
  const policyById = new Map(sources.policies.map((policy) => [policy.policyId, policy]));
  const approvalStates = new Map<string, ApprovalItem['state']>();
  for (const event of ordered) {
    if (event.type === 'approval.decided') {
      approvalStates.set(event.approvalId, event.verdict === 'approve' ? 'approved' : 'rejected');
    } else if (event.type === 'approval.expired' && event.escalatedTo === undefined) {
      approvalStates.set(event.approvalId, 'expired');
    }
  }

  const toItem = (event: RunEvent): LogItem => {
    switch (event.type) {
      case 'run.started':
        return line(
          event,
          'step',
          'Run started',
          `${event.workflow}, started by ${sources.personName(event.initiator)}, acting as ${event.persona}`,
        );
      case 'run.parked':
        return line(event, 'warn', PARK_REASON[event.reason]);
      case 'run.resumed':
        return line(event, 'plain', 'The run continues');
      case 'run.completed':
        return line(event, 'done', 'Run completed', `Cost ${formatCost(event.costMicroUsd)}`);
      case 'run.failed':
        return line(event, 'deny', 'Run failed', event.error.message);
      case 'run.cancelled':
        return line(event, 'deny', `Run cancelled by ${sources.personName(event.cancelledBy)}`, event.reason);
      case 'step.started':
        return line(
          event,
          'step',
          `${withItem(event.stepId, event.itemKey)}: ${STEP_KIND[event.kind]}`,
          event.attempt > 1 ? `Attempt ${event.attempt}` : undefined,
        );
      case 'step.completed':
        return line(
          event,
          'plain',
          `${withItem(event.stepId, event.itemKey)} finished`,
          event.port === undefined ? undefined : `Result: ${event.port}`,
        );
      case 'step.failed':
        return line(event, 'deny', `${withItem(event.stepId, event.itemKey)} failed`, event.error.message);
      case 'step.retried':
        return line(
          event,
          'warn',
          `${withItem(event.stepId, event.itemKey)}: trying again (attempt ${event.attempt})`,
          event.cause.message,
        );
      case 'model.called':
        return line(
          event,
          'plain',
          `Model call: the “${event.modelRole}” model${event.fallback ? ' (fallback)' : ''}`,
          `${event.modelId} · ${event.inputTokens} tokens in, ${event.outputTokens} out · ${formatDurationMs(event.latencyMs)} · ${formatCost(event.costMicroUsd)}`,
        );
      case 'context.queried':
        return line(
          event,
          'plain',
          'Asked the context graph',
          `“${event.ref.query}” · ${event.ref.ontologyVersion} · as ${event.ref.persona}`,
        );
      case 'compensation.started':
        return line(event, 'warn', `Undoing ${event.stepId} with ${toolLabel(event.tool)}`);
      case 'compensation.completed':
        return line(
          event,
          event.outcome === 'succeeded' ? 'plain' : 'deny',
          event.outcome === 'succeeded'
            ? `${event.stepId} was undone`
            : `${event.stepId} could not be undone: a person must reconcile it`,
        );
      case 'approval.requested':
        return {
          type: 'approval',
          seq: event.seq,
          time: event.time,
          approvalId: event.approvalId,
          stepId: event.stepId,
          role: event.requiredRole,
          expiresAt: event.expiresAt,
          state: approvalStates.get(event.approvalId) ?? 'waiting',
        };
      case 'approval.decided':
        return line(
          event,
          event.verdict === 'approve' ? 'allow' : 'deny',
          event.verdict === 'approve' ? 'A person approved' : 'A person rejected',
          `Decided by ${sources.personName(event.decidedBy)}`,
        );
      case 'approval.expired':
        return line(
          event,
          'warn',
          event.escalatedTo === undefined
            ? 'Nobody decided in time: the request ended'
            : `Nobody decided in time: the request moved to ${roleLabel(event.escalatedTo)}`,
        );
      case 'tool.called': {
        const record = paired.get(event.seq);
        const recorded = record?.policyIds
          .map((id) => policyById.get(id))
          .find((found) => found !== undefined);
        // Until the decision record is matched, a denial names its determining policies itself.
        const named =
          recorded === undefined
            ? namedRule(event.determiningPolicies ?? [], sources, policyById)
            : undefined;
        const policy = recorded ?? named?.policy;
        return {
          type: 'decision',
          seq: event.seq,
          time: event.time,
          effect: event.decision === 'allowed' ? 'allowed' : 'blocked',
          tool: event.tool,
          stepId: event.stepId,
          itemKey: event.itemKey,
          caller: CALLER[event.lane],
          outcome: OUTCOME[event.outcome],
          uncertain:
            event.outcome === 'unknown' ||
            event.ledgerState === 'RESERVED' ||
            event.ledgerState === 'UNKNOWN',
          latencyMs: event.latencyMs,
          rule: policy === undefined ? named?.rule : plainRule(policy, sources.variants),
          reason: record?.reason ?? event.reading,
          policy,
        };
      }
    }
  };
  return ordered.map(toItem);
}

/**
 * What a screen reader hears when an item arrives. Decisions, approvals and the end of the run are
 * announced; the rest of the log is there to read, not to interrupt.
 */
export function announcement(item: LogItem): string | undefined {
  if (item.type === 'decision') {
    const word = item.effect === 'allowed' ? 'Allowed' : 'Blocked';
    return `${word}: ${toolLabel(item.tool)}. ${item.rule ?? item.reason ?? ''}`.trim();
  }
  if (item.type === 'approval') {
    return item.state === 'waiting' ? `Waiting for approval by ${roleLabel(item.role)}.` : undefined;
  }
  if (item.tone === 'done' || item.title.startsWith('Run ') || item.title.startsWith('A person')) {
    return item.detail === undefined ? `${item.title}.` : `${item.title}. ${item.detail}.`;
  }
  return undefined;
}
