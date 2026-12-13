import type { FastifyBaseLogger } from 'fastify';
import type { QueueConsumer, QueueMessage } from '../ports/aws.ts';

/**
 * The service's background work: two queue consumers (run events; approval and operator requests) and two timers (the outbox
 * relay, the approval expiry sweep). Each loop stops when the signal aborts and is awaited at shutdown, so an
 * in-flight message is finished, not cut off.
 */

/** Consumes one queue: handled messages are deleted; the rest are left for redelivery and, in the end, the DLQ. */
export async function consumeQueue(
  name: string,
  queue: QueueConsumer,
  handle: (message: QueueMessage) => Promise<boolean>,
  log: FastifyBaseLogger,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    try {
      const messages = await queue.receive(signal);
      const handled: string[] = [];
      for (const message of messages) {
        try {
          if (await handle(message)) handled.push(message.receiptHandle);
        } catch (error) {
          // Left on the queue: it becomes visible again after the visibility timeout.
          log.error(
            { err: error, queue: name, messageId: message.id, receiveCount: message.receiveCount },
            'message failed',
          );
        }
      }
      if (handled.length > 0) await queue.delete(handled);
    } catch (error) {
      if (signal.aborted) break;
      log.error({ err: error, queue: name }, 'receiving failed; retrying shortly');
      await pause(5_000, signal);
    }
  }
}

/** Runs a task every `intervalMs` until the signal aborts. A failed round is logged and the next one runs. */
export async function every(
  name: string,
  intervalMs: number,
  task: (signal: AbortSignal) => Promise<unknown>,
  log: FastifyBaseLogger,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await task(signal);
    } catch (error) {
      log.error({ err: error, task: name }, 'periodic task failed');
    }
    await pause(intervalMs, signal);
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}
