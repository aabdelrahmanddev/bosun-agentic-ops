import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  ProvisionedThroughputExceededException,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { IdempotencyKeySchema, type LedgerEntry, LedgerEntrySchema } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import { dynamoLedger } from '../src/adapters/dynamo-ledger.ts';
import { RUN_ID, TENANT } from './support/fixtures.ts';

/**
 * The DynamoDB adapter against the SDK itself, with the network replaced by a middleware that records each
 * marshalled command and answers as DynamoDB would. It proves the key layout the tenant session's
 * `LeadingKeys` condition relies on, the condition expressions, and how each outcome maps to the port.
 */

interface Sent {
  readonly command: string;
  readonly input: Record<string, unknown>;
}

function recordingClient(answer: (sent: Sent) => Record<string, unknown> | Error) {
  const sent: Sent[] = [];
  const base = new DynamoDBClient({
    region: 'eu-central-1',
    credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'example' },
    maxAttempts: 1,
  });
  base.middlewareStack.add(
    (_next, context) => async (args) => {
      const call: Sent = { command: String(context.commandName), input: Object(args.input) };
      sent.push(call);
      const reply = answer(call);
      if (reply instanceof Error) throw reply;
      return { output: { $metadata: {}, ...reply }, response: {} };
    },
    // At the build step the document client has marshalled the input into DynamoDB's attribute values.
    { step: 'build', name: 'answerLocally' },
  );
  return { client: DynamoDBDocumentClient.from(base), sent };
}

const KEY = IdempotencyKeySchema.parse(`step:post-fees:${'c'.repeat(64)}`);
const ENTRY: LedgerEntry = LedgerEntrySchema.parse({
  tenantId: TENANT,
  environment: 'test',
  idempotencyKey: KEY,
  actionHash: 'a'.repeat(64),
  state: 'RESERVED',
  attempts: 1,
  runId: RUN_ID,
  stepId: 'post-fees',
  tool: 'tms___postCharge',
  lane: 'step',
  createdAt: '2026-12-13T10:15:00.000Z',
  updatedAt: '2026-12-13T10:15:00.000Z',
  expiresAt: 1_800_000_000,
});

const ledgerOf = (client: DynamoDBDocumentClient) =>
  dynamoLedger({
    client,
    tableName: 'bosun-dev-ledger',
    claimTag: 'tag-1',
    signal: new AbortController().signal,
  });

const conditionFailed = () =>
  new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} });

describe('DynamoDB ledger adapter', () => {
  it('writes an entry under the tenant#environment partition with a create-only condition and the claim', async () => {
    const { client, sent } = recordingClient(() => ({}));
    expect(await ledgerOf(client).putEntryIfAbsent(ENTRY)).toBe(true);
    const [put] = sent;
    expect(put?.command).toBe('PutItemCommand');
    expect(put?.input).toMatchObject({
      TableName: 'bosun-dev-ledger',
      ConditionExpression: 'attribute_not_exists(#sk)',
      ExpressionAttributeNames: { '#sk': 'sk' },
      Item: {
        pk: { S: `${TENANT}#test` },
        sk: { S: `IDEM#${KEY}` },
        state: { S: 'RESERVED' },
        claimTag: { S: 'tag-1' },
        expiresAt: { N: '1800000000' },
      },
    });
  });

  it('turns a failed condition into false and any other error into a throw', async () => {
    const lost = recordingClient(() => conditionFailed());
    expect(await ledgerOf(lost.client).putEntryIfAbsent(ENTRY)).toBe(false);
    const throttled = recordingClient(
      () => new ProvisionedThroughputExceededException({ message: 'slow down', $metadata: {} }),
    );
    await expect(ledgerOf(throttled.client).putEntryIfAbsent(ENTRY)).rejects.toThrow('slow down');
  });

  it('replaces an entry only from the expected states and attempt, claiming it on a new attempt', async () => {
    const { client, sent } = recordingClient(() => ({}));
    await ledgerOf(client).replaceEntryIf(
      { ...ENTRY, attempts: 2 },
      { states: ['RESERVED', 'UNKNOWN'], attempts: 1 },
    );
    const update = sent[0]?.input;
    expect(update).toMatchObject({
      Key: { pk: { S: `${TENANT}#test` }, sk: { S: `IDEM#${KEY}` } },
      ConditionExpression: 'attribute_exists(#sk) AND #state IN (:s0, :s1) AND #attempts = :attempts',
    });
    expect(JSON.stringify(update)).toContain('"tag-1"');
    expect(String(update?.UpdateExpression)).toContain('REMOVE');

    const settle = recordingClient(() => ({}));
    await ledgerOf(settle.client).replaceEntryIf(
      { ...ENTRY, state: 'COMMITTED', resultRef: 'x' },
      { states: ['RESERVED'], attempts: 1 },
    );
    expect(JSON.stringify(settle.sent[0]?.input)).not.toContain('"tag-1"');
  });

  it('removes every optional field a replacing entry leaves out, so a fresh claim drops resendOf', async () => {
    const removedNames = (input: Record<string, unknown> | undefined) => {
      const expression = String(input?.UpdateExpression);
      const names = Object(input?.ExpressionAttributeNames) as Record<string, string>;
      const removed = expression.includes(' REMOVE ') ? (expression.split(' REMOVE ')[1] ?? '') : '';
      return removed
        .split(', ')
        .filter(Boolean)
        .map((alias) => names[alias]);
    };

    // A resend of an open write records what it resent.
    const resend = recordingClient(() => ({}));
    await ledgerOf(resend.client).replaceEntryIf(
      { ...ENTRY, attempts: 2, resendOf: 'RESERVED' },
      { states: ['RESERVED'], attempts: 1 },
    );
    expect(JSON.stringify(resend.sent[0]?.input)).toContain('"resendOf"');
    expect(removedNames(resend.sent[0]?.input)).not.toContain('resendOf');

    // A fresh claim after a definite failure resends nothing that may have landed: the stored field must go,
    // or the response interceptor would keep a closed write's share counted.
    const fresh = recordingClient(() => ({}));
    await ledgerOf(fresh.client).replaceEntryIf(
      { ...ENTRY, attempts: 3 },
      { states: ['FAILED_DEFINITE'], attempts: 2 },
    );
    expect(removedNames(fresh.sent[0]?.input)).toEqual(
      expect.arrayContaining(['resendOf', 'failure', 'resultRef']),
    );
  });

  it('reserves against a counter in one transaction and maps the cancellation reasons', async () => {
    const reservation = {
      ref: { tenantId: TENANT, environment: 'test' as const, runId: RUN_ID, tool: ENTRY.tool },
      reservationId: KEY,
      count: 1,
      sumMinor: 18_000,
      limit: { sumMinor: 50_000 },
      at: '2026-12-13T10:15:00.000Z',
      expiresAt: 1_800_000_000,
    };
    const ok = recordingClient(() => ({}));
    expect(await ledgerOf(ok.client).reserveCounter(reservation)).toBe('reserved');
    expect(ok.sent[0]?.command).toBe('TransactWriteItemsCommand');
    expect(JSON.stringify(ok.sent[0]?.input)).toContain(`"RSV#${RUN_ID}#tms___postCharge#${KEY}"`);
    expect(JSON.stringify(ok.sent[0]?.input)).toContain('#sum <= :maxSum');

    const cancelled = (codes: string[]) =>
      recordingClient(
        () =>
          new TransactionCanceledException({
            message: 'cancelled',
            $metadata: {},
            CancellationReasons: codes.map((Code) => ({ Code })),
          }),
      );
    expect(
      await ledgerOf(cancelled(['ConditionalCheckFailed', 'None']).client).reserveCounter(reservation),
    ).toBe('already_reserved');
    expect(
      await ledgerOf(cancelled(['None', 'ConditionalCheckFailed']).client).reserveCounter(reservation),
    ).toBe('limit_exceeded');
    await expect(
      ledgerOf(cancelled(['None', 'TransactionConflict']).client).reserveCounter(reservation),
    ).rejects.toThrow();
  });

  it('burns a nonce once, and again only for the same call', async () => {
    const { client, sent } = recordingClient(() => ({}));
    await ledgerOf(client).burn({
      tenantId: TENANT,
      environment: 'test',
      nonce: 'bm9uY2Utb2YtdGhpcy10b2tlbg',
      usedFor: KEY,
      expiresAt: 1_800_000_000,
    });
    expect(sent[0]?.input).toMatchObject({
      Item: { pk: { S: `${TENANT}#test` }, sk: { S: 'NONCE#bm9uY2Utb2YtdGhpcy10b2tlbg' } },
      ConditionExpression: 'attribute_not_exists(#sk) OR #usedFor = :usedFor',
    });
    const spent = recordingClient(() => conditionFailed());
    expect(
      await ledgerOf(spent.client).burn({
        tenantId: TENANT,
        environment: 'test',
        nonce: 'bm9uY2Utb2YtdGhpcy10b2tlbg',
        usedFor: KEY,
        expiresAt: 1,
      }),
    ).toBe(false);
  });

  it('aborts a call that does not answer within its time-out', async () => {
    // An HTTP handler that never answers, and gives up only when the SDK passes it an aborted signal.
    const silent = {
      metadata: { handlerProtocol: 'http/1.1' },
      httpHandlerConfigs: () => ({}),
      updateHttpClientConfig: () => undefined,
      handle: (_request: unknown, options?: { abortSignal?: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          options?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    };
    const base = new DynamoDBClient({
      region: 'eu-central-1',
      credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'example' },
      maxAttempts: 1,
      requestHandler: silent,
    });
    const ledger = dynamoLedger({
      client: DynamoDBDocumentClient.from(base),
      tableName: 'bosun-dev-ledger',
      claimTag: 'tag-1',
      signal: new AbortController().signal,
      callTimeoutMs: 20,
    });
    const started = Date.now();
    await expect(ledger.putEntryIfAbsent(ENTRY)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
