import { DeleteMessageBatchCommand, ReceiveMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { QueueConsumer, QueueMessage } from '../../ports/aws.ts';

/**
 * One SQS queue of the cell, long-polled from inside the service. A message is deleted only after it was handled;
 * one that fails becomes visible again after the queue's visibility timeout and, after the redrive policy's
 * count, moves to the dead-letter queue. The task role holds the consume grants.
 */
export class SqsConsumer implements QueueConsumer {
  readonly #client: SQSClient;
  readonly #queueUrl: string;

  constructor(client: SQSClient, queueUrl: string) {
    this.#client = client;
    this.#queueUrl = queueUrl;
  }

  async receive(signal: AbortSignal): Promise<QueueMessage[]> {
    try {
      const output = await this.#client.send(
        new ReceiveMessageCommand({
          QueueUrl: this.#queueUrl,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: 20,
          MessageSystemAttributeNames: ['ApproximateReceiveCount'],
        }),
        { abortSignal: signal },
      );
      return (output.Messages ?? []).flatMap((message) =>
        message.MessageId === undefined || message.ReceiptHandle === undefined || message.Body === undefined
          ? []
          : [
              {
                id: message.MessageId,
                body: message.Body,
                receiptHandle: message.ReceiptHandle,
                receiveCount: Number(message.Attributes?.ApproximateReceiveCount ?? '1'),
              },
            ],
      );
    } catch (error) {
      if (signal.aborted) return [];
      throw error;
    }
  }

  async delete(receiptHandles: readonly string[]): Promise<void> {
    for (let start = 0; start < receiptHandles.length; start += 10) {
      const batch = receiptHandles.slice(start, start + 10);
      await this.#client.send(
        new DeleteMessageBatchCommand({
          QueueUrl: this.#queueUrl,
          Entries: batch.map((handle, index) => ({ Id: String(index), ReceiptHandle: handle })),
        }),
      );
    }
  }
}
