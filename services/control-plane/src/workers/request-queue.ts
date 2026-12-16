import { safeJson } from '../modules/common.ts';
import type { QueueMessage } from '../ports/aws.ts';

/**
 * The executor's request queue carries two kinds of message: approval requests (`ApprovalRequestMessage`, which
 * has no `kind`) and operator requests (`OperatorRequestMessage`, `kind: 'operator'`). Each goes to its own intake,
 * which parses it in full; a message that neither accepts stays on the queue, is redelivered and ends in the
 * dead-letter queue.
 */
export function requestQueueHandler(intakes: {
  readonly approvals: { intake(message: QueueMessage): Promise<boolean> };
  readonly operators: { intake(message: QueueMessage): Promise<boolean> };
}): (message: QueueMessage) => Promise<boolean> {
  return (message) => {
    const body = safeJson(message.body);
    const isOperator =
      typeof body === 'object' && body !== null && 'kind' in body && body.kind === 'operator';
    return isOperator ? intakes.operators.intake(message) : intakes.approvals.intake(message);
  };
}
