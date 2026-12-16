import type { RunEvent } from '@bosun/contracts';
import type { ChangeEntry, Shipment } from './sandbox.ts';
import { FEE_TOOL, WEIGHT_OPERATION, WEIGHT_TOOL } from './script.ts';

/**
 * What a run's events establish, folded as they arrive: the fee decisions, the approval, the ledger states of
 * the weight correction, the model ids and the cost. Pure, so the stage-7 outcome checks and the end-to-end
 * test read the same numbers, and the folding can be tested without AWS.
 */

type ToolCalled = Extract<RunEvent, { type: 'tool.called' }>;
type ModelCalled = Extract<RunEvent, { type: 'model.called' }>;

export interface FeeSummary {
  /** Fees the policy allowed in the deterministic step lane, without approval. */
  readonly allowedWithoutApproval: number;
  /** Fees the policy denied. */
  readonly denied: number;
  /** Fees posted in the approved lane, after a person approved. */
  readonly allowedAfterApproval: number;
}

export class RunFacts {
  readonly toolCalls: ToolCalled[] = [];
  readonly modelCalls: ModelCalled[] = [];
  readonly approvalsRequested: string[] = [];
  readonly approvalsDecided: { approvalId: string; verdict: string; decidedBy: string; time: string }[] = [];
  traceId: string | undefined;
  terminal: 'completed' | 'failed' | 'cancelled' | undefined;
  failure: string | undefined;
  costMicroUsd: number | undefined;
  auditHash: string | undefined;
  /** Steps that were retried, with the cause: the visible half of the recovered failure. */
  readonly retries: { stepId: string; attempt: number; cause: string }[] = [];

  consume(event: RunEvent): void {
    this.traceId ??= event.traceId;
    switch (event.type) {
      case 'tool.called':
        this.toolCalls.push(event);
        return;
      case 'model.called':
        this.modelCalls.push(event);
        return;
      case 'approval.requested':
        this.approvalsRequested.push(event.approvalId);
        return;
      case 'approval.decided':
        this.approvalsDecided.push({
          approvalId: event.approvalId,
          verdict: event.verdict,
          decidedBy: event.decidedBy,
          time: event.time,
        });
        return;
      case 'step.retried':
        this.retries.push({ stepId: event.stepId, attempt: event.attempt, cause: event.cause.message });
        return;
      case 'run.completed':
        this.terminal = 'completed';
        this.costMicroUsd = event.costMicroUsd;
        this.auditHash = event.auditHash;
        return;
      case 'run.failed':
        this.terminal = 'failed';
        this.costMicroUsd = event.costMicroUsd;
        this.failure = `${event.error.code}: ${event.error.message}`;
        return;
      case 'run.cancelled':
        this.terminal = 'cancelled';
        return;
      default:
        return;
    }
  }

  get fees(): FeeSummary {
    const fees = this.toolCalls.filter((call) => call.tool === FEE_TOOL);
    return {
      allowedWithoutApproval: fees.filter((call) => call.decision === 'allowed' && call.lane !== 'approved')
        .length,
      denied: fees.filter((call) => call.decision === 'denied').length,
      allowedAfterApproval: fees.filter((call) => call.decision === 'allowed' && call.lane === 'approved')
        .length,
    };
  }

  /** The first denied fee: the one the cumulative limit stopped. */
  get deniedFee(): ToolCalled | undefined {
    return this.toolCalls.find((call) => call.tool === FEE_TOOL && call.decision === 'denied');
  }

  /** The ledger states reported for each idempotency key of the weight correction, in event order. */
  get weightLedger(): Map<string, string[]> {
    const ledger = new Map<string, string[]>();
    for (const call of this.toolCalls) {
      if (call.tool !== WEIGHT_TOOL || call.idempotencyKey === undefined) continue;
      const states = ledger.get(call.idempotencyKey) ?? [];
      if (call.ledgerState !== undefined) states.push(call.ledgerState);
      ledger.set(call.idempotencyKey, states);
    }
    return ledger;
  }

  /**
   * The weight correction whose response was lost: the key with an `unknown` outcome (or a non-final ledger
   * state) before it ended `COMMITTED`.
   */
  get recoveredWeightCorrection(): { idempotencyKey: string; ledgerStates: string[] } | undefined {
    const unknownKeys = new Set(
      this.toolCalls
        .filter(
          (call) =>
            call.tool === WEIGHT_TOOL &&
            (call.outcome === 'unknown' || call.ledgerState === 'UNKNOWN' || call.ledgerState === 'RESERVED'),
        )
        .flatMap((call) => (call.idempotencyKey === undefined ? [] : [call.idempotencyKey])),
    );
    for (const [idempotencyKey, ledgerStates] of this.weightLedger) {
      if (unknownKeys.has(idempotencyKey)) return { idempotencyKey, ledgerStates };
    }
    return undefined;
  }

  /** Every model id the run reported, de-duplicated, in order of first use. */
  get modelIds(): string[] {
    return [...new Set(this.modelCalls.map((call) => call.modelId))];
  }
}

export interface SandboxOutcome {
  /**
   * Re-weigh fees of this rehearsal that are still POSTED: the shipment's POSTED charges that a `postCharge`
   * since the last reset created. A reset voids the charges of earlier rehearsals and keeps them on the
   * shipment, so the shipment alone would not say which rehearsal a charge belongs to.
   */
  readonly postedFees: number;
  /** Weight corrections in the change log since the last reset. */
  readonly weightCorrections: number;
  /** Corrections per container: each corrected container should appear exactly once. */
  readonly correctionsPerContainer: Readonly<Record<string, number>>;
  /**
   * Change-log entries for the faulted correction. Found by its client reference when the platform's key is
   * in the log; else by the container of the first correction, which is the call the fault (armed for one
   * call) hit.
   */
  readonly faultedCorrection: { readonly containerNo: string | undefined; readonly entries: number };
}

function containerOf(entry: ChangeEntry): string | undefined {
  const value = entry.after?.containerNo ?? entry.before?.containerNo;
  return typeof value === 'string' ? value : undefined;
}

/** The ids of the charges the change log says were created: the `after` state of each `postCharge`. */
function postedChargeIds(changes: readonly ChangeEntry[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of changes) {
    const id = entry.operation === 'postCharge' ? entry.after?.chargeId : undefined;
    if (typeof id === 'string') ids.add(id);
  }
  return ids;
}

/**
 * The outcome as the system of record holds it. `changes` must be the shipment's change log since the last
 * reset (`SandboxAdmin.changeLog`), which is what makes every count one rehearsal's.
 */
export function sandboxOutcome(
  shipment: Shipment,
  changes: readonly ChangeEntry[],
  faultedKey: string | undefined,
): SandboxOutcome {
  const thisRehearsal = postedChargeIds(changes);
  const corrections = changes
    .filter((entry) => entry.operation === WEIGHT_OPERATION)
    .sort((a, b) => a.time.localeCompare(b.time));
  const perContainer: Record<string, number> = {};
  for (const entry of corrections) {
    const container = containerOf(entry) ?? 'unknown';
    perContainer[container] = (perContainer[container] ?? 0) + 1;
  }
  const byKey = faultedKey === undefined ? [] : corrections.filter((entry) => entry.clientRef === faultedKey);
  const [first] = byKey.length > 0 ? byKey : corrections;
  const faultedContainer = first === undefined ? undefined : containerOf(first);
  return {
    postedFees: shipment.charges.filter(
      (charge) =>
        charge.chargeType === 'REWEIGH_FEE' &&
        charge.status === 'POSTED' &&
        thisRehearsal.has(charge.chargeId),
    ).length,
    weightCorrections: corrections.length,
    correctionsPerContainer: perContainer,
    faultedCorrection: {
      containerNo: faultedContainer,
      entries:
        byKey.length > 0
          ? byKey.length
          : faultedContainer === undefined
            ? 0
            : (perContainer[faultedContainer] ?? 0),
    },
  };
}
