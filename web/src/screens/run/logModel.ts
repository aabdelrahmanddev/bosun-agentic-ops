import {
  DEFAULT_PORT,
  type ParkReason,
  type PolicyDecisionRecord,
  type PolicyRecord,
  type PolicyVariant,
  type RunEvent,
  type RunEventOf,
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
  /** Who made the call, in words; for a denied call, who requested it. */
  caller: string;
  /** What happened at the target, in words. */
  outcome: string;
  /** The outcome is not established, or the write is only reserved: worth a second look. */
  uncertain: boolean;
  /** The call writes (it carries an idempotency key or reached the ledger); a read changes nothing. */
  write: boolean;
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
  state: 'waiting' | 'approved' | 'rejected' | 'expired' | 'escalated';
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

/** Who made a call that went through the gateway to the system. */
const CALLER: Record<RunEventOf<'tool.called'>['lane'], string> = {
  agent: 'Called by the agent',
  step: 'Called by a deterministic step',
  approved: 'Called with a person’s approval',
};

/** Who asked for a call the gateway denied: it was requested, not called. */
const REQUESTER: Record<RunEventOf<'tool.called'>['lane'], string> = {
  agent: 'Requested by the agent',
  step: 'Requested by a deterministic step',
  approved: 'Requested with a person’s approval',
};

/** What happened at the target system. The words are the same for every tool, so they name no system. */
const OUTCOME: Record<RunEventOf<'tool.called'>['outcome'], string> = {
  succeeded: 'The system did it.',
  failed: 'The system refused the call. Nothing changed.',
  replayed: 'Already done: the recorded result was used and the system was not called again.',
  unknown: 'No answer came back. Whether it happened is not known yet; it will not be retried blind.',
  not_called: 'Stopped at the gateway; the system was not called.',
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

/** A lookup with no answer: it changed nothing, so the platform may ask again. */
const UNKNOWN_READ = 'No answer came back. A lookup changes nothing, so it can be repeated safely.';

/**
 * A refused attempt of a write that is still open (D-036), when an earlier attempt may have landed: the gateway
 * denied a resend, or refused the policy session of a later attempt. This attempt was not sent; the write is
 * not settled.
 */
const DENIED_OPEN_WRITE =
  'This attempt was not sent, but an earlier one may have landed. The run settles the write from the ledger or waits for an operator; it is never sent again blind.';

/**
 * A write refused with the run's policy session before anything of it could have landed. Whether the run sends it
 * again depends on the attempt: after the last one, or once the session was renewed five times, the write waits
 * for an operator instead (D-032). So the words say only what holds on every attempt.
 */
const SESSION_REFUSED_WRITE =
  'This attempt was not sent. Any later attempt carries the same key, so the write is made at most once.';

/** A refused write whose reading names no reason the log knows: it claims nothing about earlier attempts. */
const DENIED_WRITE =
  'This attempt was not sent. The run settles the write from the ledger or waits for an operator; it is never sent again blind.';

/**
 * The two readings the executor gives a write the policy engine refused without a denial (its `engineRefusal`),
 * matched on the phrases the executor's own tests pin. The web sees only the reading: the reason code behind the
 * first (`RESEND_DENIED_REASON`) lives in `@bosun/core`, which the web does not import.
 */
const RESEND_DENIED = /denied this resend/;
const SESSION_REFUSED = /refused the policy session/;

/** Writes carry a platform-derived idempotency key and reach the ledger; reads do neither. */
const isWrite = (event: RunEventOf<'tool.called'>) =>
  event.idempotencyKey !== undefined || event.ledgerState !== undefined;

/**
 * Whether a call may have reached the system: allowed, and not settled as never made. A later attempt under the
 * same key is then a resend of a write that may have landed.
 */
const mayHaveLanded = (event: RunEventOf<'tool.called'>) =>
  event.decision === 'allowed' &&
  (event.outcome === 'succeeded' || event.outcome === 'replayed' || event.outcome === 'unknown');

/**
 * What happened at the system, in words. A denial does not always mean "not called": a refused attempt of an
 * open write leaves the outcome of the write unknown, and the words say both. They speak of an earlier attempt
 * only when the gateway said it denied a resend, or the log holds an earlier call under the same key that may
 * have landed (`earlierMayHaveLanded`).
 */
function outcomeWords(event: RunEventOf<'tool.called'>, earlierMayHaveLanded: boolean): string {
  if (event.outcome !== 'unknown') {
    return OUTCOME[event.outcome];
  }
  if (!isWrite(event)) {
    return event.decision === 'denied'
      ? 'This attempt was not sent. A lookup changes nothing, so it can be repeated safely.'
      : UNKNOWN_READ;
  }
  if (event.decision === 'allowed') {
    return OUTCOME.unknown;
  }
  const reading = event.reading ?? '';
  if (earlierMayHaveLanded || RESEND_DENIED.test(reading)) {
    return DENIED_OPEN_WRITE;
  }
  return SESSION_REFUSED.test(reading) ? SESSION_REFUSED_WRITE : DENIED_WRITE;
}

/** The calls that resend a write an earlier call under the same key may have made, by sequence number. */
function resends(ordered: readonly RunEvent[]): Set<number> {
  const found = new Set<number>();
  const landed = new Set<string>();
  for (const event of ordered) {
    if (event.type !== 'tool.called' || event.idempotencyKey === undefined) {
      continue;
    }
    if (landed.has(event.idempotencyKey)) {
      found.add(event.seq);
    }
    if (mayHaveLanded(event)) {
      landed.add(event.idempotencyKey);
    }
  }
  return found;
}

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

/** Where a wait is, in words: its step and element. `undefined` for a wait that names no step. */
const waitWhere = (event: RunEventOf<'run.parked'> | RunEventOf<'run.resumed'>) =>
  event.stepId === undefined ? undefined : `step ${withItem(event.stepId, event.itemKey)}`;

/**
 * The parks for an operator that repeat one still open: a later delivery of the same operator task (a Step
 * Functions retry) parked again with a new task token, and its request replaced the earlier one. A park is named
 * by its step and, in a `foreach`, its element (D-038), and repeats one only when nothing happened for that name
 * since the park before: an answer resumes it, and a step that runs again shows its own events before it parks.
 * The elements of a `Map` run at once, so another element's events and parks say nothing about this one. A park
 * that names no element, of a step outside a `foreach` or from before the executor named elements, ends with any
 * event of its step.
 */
function operatorReparks(ordered: readonly RunEvent[]): Set<number> {
  const reparks = new Set<number>();
  // Per step, the elements ('' for none) parked for an operator with nothing since for them.
  const open = new Map<string, Set<string>>();
  for (const event of ordered) {
    const step = 'stepId' in event ? event.stepId : undefined;
    const item = 'itemKey' in event ? event.itemKey : undefined;
    if (event.type === 'run.parked' && event.reason === 'operator') {
      const parked = open.get(step ?? '') ?? new Set<string>();
      if (parked.has(item ?? '')) {
        reparks.add(event.seq);
      }
      parked.add(item ?? '');
      open.set(step ?? '', parked);
    } else if (step === undefined) {
      // A resume that names no step, or the run starting or ending, ends every park.
      open.clear();
    } else if (item === undefined) {
      // An event of the step as a whole ends every park of the step.
      open.delete(step);
    } else {
      // An element's event ends its own park, and the step's park that names no element.
      open.get(step)?.delete(item);
      open.get(step)?.delete('');
    }
  }
  return reparks;
}

/** A wait the run is in: what it waits for, and its name, the step and, in a `foreach`, the element (D-038). */
export interface OpenWait {
  reason: ParkReason;
  stepId: string | undefined;
  itemKey: string | undefined;
}

const waitName = (event: RunEventOf<'run.parked'> | RunEventOf<'run.resumed'>) =>
  `${event.stepId ?? ''}\u0000${event.itemKey ?? ''}`;

const RUN_ENDS: ReadonlySet<RunEvent['type']> = new Set(['run.completed', 'run.failed', 'run.cancelled']);

/**
 * Follows the run's waits through its events in sequence order, by the projector's rule (core `foldRun`): a park
 * opens the wait of its name, a park delivered again opens nothing more, `run.resumed` ends the wait of its own
 * name only, and once the run has ended nothing is open. `visit` sees the waits still open after each event.
 */
function followWaits(
  ordered: readonly RunEvent[],
  visit?: (event: RunEvent, open: ReadonlyMap<string, OpenWait>) => void,
): ReadonlyMap<string, OpenWait> {
  const open = new Map<string, OpenWait>();
  let ended = false;
  for (const event of ordered) {
    if (RUN_ENDS.has(event.type)) {
      ended = true;
      open.clear();
    } else if (event.type === 'run.parked' && !ended) {
      open.set(waitName(event), { reason: event.reason, stepId: event.stepId, itemKey: event.itemKey });
    } else if (event.type === 'run.resumed') {
      open.delete(waitName(event));
    }
    visit?.(event, open);
  }
  return open;
}

/** The waits still open after these events, oldest first. The run is parked while there is one. */
export function openWaits(events: readonly RunEvent[]): OpenWait[] {
  return [...followWaits([...events].sort((a, b) => a.seq - b.seq)).values()];
}

/**
 * What the open waits wait for, when they all wait for the same thing. `undefined` when none is open, or when
 * they wait for different things (an approver for one element, an operator for another).
 */
export function waitingFor(waits: readonly OpenWait[]): ParkReason | undefined {
  const [first, ...rest] = waits;
  return first !== undefined && rest.every((wait) => wait.reason === first.reason) ? first.reason : undefined;
}

/** The run log as the screen shows it: one item per event, in sequence order, decisions joined to their policy. */
export function buildLog(events: readonly RunEvent[], sources: LogSources): LogItem[] {
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  const reparks = operatorReparks(ordered);
  // For each resume, how many waits are still open after it.
  const waitsLeft = new Map<number, number>();
  followWaits(ordered, (event, open) => {
    if (event.type === 'run.resumed') {
      waitsLeft.set(event.seq, open.size);
    }
  });
  const resent = resends(ordered);
  const paired = pairDecisions(
    ordered.filter((event) => event.type === 'tool.called'),
    sources.decisions,
  );
  const policyById = new Map(sources.policies.map((policy) => [policy.policyId, policy]));
  const approvalStates = new Map<string, ApprovalItem['state']>();
  // Both stages share an id. A later decision belongs to the role that took over.
  const escalation = new Map<string, RunEventOf<'approval.expired'>>();
  for (const event of ordered) {
    if (event.type === 'approval.decided') {
      approvalStates.set(event.approvalId, event.verdict === 'approve' ? 'approved' : 'rejected');
    } else if (event.type === 'approval.expired') {
      if (event.escalatedTo === undefined) approvalStates.set(event.approvalId, 'expired');
      else if (!escalation.has(event.approvalId)) escalation.set(event.approvalId, event);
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
      case 'run.parked': {
        const where = waitWhere(event);
        return reparks.has(event.seq)
          ? line(
              event,
              'warn',
              'The run is waiting for an operator: asked again',
              `A later attempt of ${where ?? 'the step'} parked the run again. Its request replaces the earlier one.`,
            )
          : line(event, 'warn', PARK_REASON[event.reason], where === undefined ? undefined : `At ${where}`);
      }
      case 'run.resumed': {
        // Every wait ends with it, a rejection or an expiry too, so it does not say the run goes on as planned.
        // Elements of a `foreach` can wait at the same time, and the run resumes only when the last of them ends.
        const where = waitWhere(event);
        const left = waitsLeft.get(event.seq) ?? 0;
        return left === 0
          ? line(
              event,
              'plain',
              'The run resumes',
              where === undefined ? undefined : `The wait at ${where} has ended.`,
            )
          : line(
              event,
              'warn',
              'The run is still waiting',
              `${where === undefined ? 'One wait' : `The wait at ${where}`} has ended; ${left} more ${left === 1 ? 'is' : 'are'} still open.`,
            );
      }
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
          // Every step without ports of its own leaves through the default one: naming it says nothing.
          event.port === undefined || event.port === DEFAULT_PORT ? undefined : `Result: ${event.port}`,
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
          state:
            event.seq < (escalation.get(event.approvalId)?.seq ?? 0)
              ? 'escalated'
              : (approvalStates.get(event.approvalId) ?? 'waiting'),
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
          // A denied call never reached the system: it was requested, not made.
          caller:
            event.decision === 'denied' || event.outcome === 'not_called'
              ? REQUESTER[event.lane]
              : CALLER[event.lane],
          outcome: outcomeWords(event, resent.has(event.seq)),
          write: isWrite(event),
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
    // An unknown outcome is said too, whichever way policy decided: it is what the person has to follow up.
    const open = item.uncertain ? ' Outcome unknown.' : '';
    return `${word}: ${toolLabel(item.tool)}.${open} ${item.rule ?? item.reason ?? ''}`.trim();
  }
  if (item.type === 'approval') {
    return item.state === 'waiting' ? `Waiting for approval by ${roleLabel(item.role)}.` : undefined;
  }
  if (item.tone === 'done' || item.title.startsWith('Run ') || item.title.startsWith('A person')) {
    return item.detail === undefined ? `${item.title}.` : `${item.title}. ${item.detail}.`;
  }
  return undefined;
}
