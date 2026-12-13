import type { LedgerState, OperatorDecision, OperatorRequest, OperatorRequestState } from '@bosun/contracts';
import { toolLabel } from '../../ui/format.ts';
import type { StampKind } from '../../ui/Stamp.tsx';

/** What a person may decide for a parked run. The compiled state machine branches on exactly these. */
export type OperatorChoice = OperatorDecision['decision'];
export const OPERATOR_CHOICES: readonly OperatorChoice[] = ['retry', 'continue', 'abandon'];

type ParkReason = OperatorRequest['reason'];

export const REQUEST_STAMP: Record<OperatorRequestState, { kind: StampKind; word: string }> = {
  open: { kind: 'waiting', word: 'Waiting' },
  decided: { kind: 'neutral', word: 'Decided' },
  superseded: { kind: 'neutral', word: 'Replaced' },
};

/** Why a run is parked: a short label for lists and the full sentence for the decision screen. */
export const PARK_WORDS: Record<ParkReason, { short: string; why: string }> = {
  outcome_unknown: {
    short: 'Outcome unknown',
    why: 'The call was sent, but no answer came back, and the platform could not establish afterwards whether the change was made. It never repeats a write blind, so the run waits for a person who can check the system.',
  },
  denied: {
    short: 'Blocked by policy',
    why: 'Policy refused the call, and this step is set to ask an operator rather than fail the run.',
  },
};

/**
 * Each choice: its name, the past tense for a decided request, and what it does. The three are equal: none is
 * the default, and each says what follows.
 */
export const CHOICE_WORDS: Record<
  OperatorChoice,
  { name: string; done: string; effect: Record<ParkReason, string> }
> = {
  retry: {
    name: 'Retry',
    done: 'Retried',
    effect: {
      outcome_unknown: 'Send the call again, through the gateway with every check.',
      denied: 'Ask again, through the gateway with every check. It passes only if a policy now allows it.',
    },
  },
  continue: {
    name: 'Continue',
    done: 'Continued',
    effect: {
      outcome_unknown: 'Treat the change as made and go on with the next step.',
      denied: 'Skip this call and go on with the next step. Nothing is sent for it.',
    },
  },
  abandon: {
    name: 'Abandon',
    done: 'Abandoned',
    effect: {
      outcome_unknown:
        'Fail this step and the run. Changes the run already made are undone where they can be.',
      denied: 'Fail this step and the run. Changes the run already made are undone where they can be.',
    },
  },
};

/** When to choose which, for the person checking the system before they decide. */
export const BEFORE_YOU_DECIDE: Record<ParkReason, string> = {
  outcome_unknown:
    'Look for the change in the connected system. If it is there, continue. If it is not, retry. If the run should not go on at all, abandon it.',
  denied:
    'A retry passes only if a policy changed since the call was blocked. Continuing skips the call. Abandoning ends the run.',
};

/** The ledger entry of the write, in words. */
export const LEDGER_WORDS: Record<LedgerState, string> = {
  RESERVED: 'Reserved: an attempt was sent and may have landed.',
  UNKNOWN: 'Unknown: the platform’s own lookup did not settle it.',
  COMMITTED: 'Committed: the ledger recorded the change as made.',
  FAILED_DEFINITE: 'Failed: the system refused the change, so nothing was made.',
};

/** "Correct weight · correct-weight, BXFU8775537": the call a request is about. */
export function requestCall(request: OperatorRequest): string {
  const where = request.itemKey === undefined ? request.stepId : `${request.stepId}, ${request.itemKey}`;
  return request.tool === undefined ? where : `${toolLabel(request.tool)} · ${where}`;
}
