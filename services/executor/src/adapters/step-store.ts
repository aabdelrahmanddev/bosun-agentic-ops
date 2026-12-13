import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import {
  type DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  type AuditRecord,
  AuditRecordSchema,
  canonicalJson,
  type Environment,
  type JsonValue,
  JsonValueSchema,
  payloadObjectPrefix,
  type RunId,
  type TenantId,
} from '@bosun/contracts';
import { sha256Hex } from '@bosun/core';
import { z } from 'zod';
import type { ObjectStore, StepRecord, StepStore } from '../ports.ts';

/**
 * The run state of one tenant environment in the step-store table (§6.3), keyed `pk` = `<tenant>#<env>#<run>`
 * (the tenant session's `dynamodb:LeadingKeys` allows `<tenant>#<env>#*` only) and `sk`:
 *
 * - `STEP#<statePath>`: a step's record, written once (first writer wins).
 * - `ITEMS#<stepId>`: the elements a `foreach` resolved, written once; by object key when large.
 * - `SEQ`: the run's event counter. `COST`: spent and reserved micro-USD. `GEN`: policy-session generation,
 *   absent for 0 and moved only by the conditional write of `advanceGeneration` after a 409.
 * - `MARK#<name>`: once-only markers. `AUDIT`: the head of the audit chain.
 */

const CALL_TIMEOUT_MS = 3000;
const INLINE_ITEMS_BYTES = 32 * 1024;
/** Run state outlives the run for the retention of step-scoped ledger keys. */
const RETENTION_SECONDS = 90 * 24 * 3600;

const StepItemSchema = z.object({
  statePath: z.string(),
  stepId: z.string(),
  itemIndex: z.int().nonnegative().optional(),
  itemKey: z.string().optional(),
  port: z.string(),
  output: z.string().optional(),
  outputRef: z.string().optional(),
  outputHash: z.string(),
  completedSeq: z.int(),
  write: z.object({ tool: z.string(), idempotencyKey: z.string(), actionHash: z.string() }).optional(),
});

function toRecord(item: z.infer<typeof StepItemSchema>): StepRecord {
  const { output, ...rest } = item;
  return {
    ...rest,
    ...(output === undefined ? {} : { output: JsonValueSchema.parse(JSON.parse(output)) }),
  };
}

export function dynamoStepStore(options: {
  readonly client: DynamoDBDocumentClient;
  readonly tableName: string;
  readonly tenantId: TenantId;
  readonly environment: Environment;
  readonly objects: ObjectStore;
  readonly signal: AbortSignal;
  readonly now: () => Date;
}): StepStore {
  const { client, tableName: TableName, tenantId, environment, objects } = options;
  const opts = () => ({
    abortSignal: AbortSignal.any([options.signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]),
  });
  const pk = (runId: RunId) => `${tenantId}#${environment}#${runId}`;
  const expiresAt = () => Math.floor(options.now().getTime() / 1000) + RETENTION_SECONDS;

  const get = async (runId: RunId, sk: string) =>
    (
      await client.send(
        new GetCommand({ TableName, Key: { pk: pk(runId), sk }, ConsistentRead: true }),
        opts(),
      )
    ).Item;

  const putIfAbsent = async (item: Record<string, unknown>): Promise<boolean> => {
    try {
      await client.send(
        new PutCommand({
          TableName,
          Item: { ...item, expiresAt: expiresAt() },
          ConditionExpression: 'attribute_not_exists(#sk)',
          ExpressionAttributeNames: { '#sk': 'sk' },
        }),
        opts(),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  };

  const counter = async (runId: RunId, sk: string, field: string, add: number): Promise<number> => {
    const output = await client.send(
      new UpdateCommand({
        TableName,
        Key: { pk: pk(runId), sk },
        UpdateExpression: 'ADD #field :add SET #expiresAt = :expires',
        ExpressionAttributeNames: { '#field': field, '#expiresAt': 'expiresAt' },
        ExpressionAttributeValues: { ':add': add, ':expires': expiresAt() },
        ReturnValues: 'UPDATED_NEW',
      }),
      opts(),
    );
    return z.object({ [field]: z.number() }).parse(output.Attributes)[field] ?? 0;
  };

  const getStep = async (runId: RunId, statePath: string): Promise<StepRecord | undefined> => {
    const item = await get(runId, `STEP#${statePath}`);
    return item === undefined ? undefined : toRecord(StepItemSchema.parse(item));
  };

  return {
    getStep,

    async putStepIfAbsent(runId, record) {
      const { output, ...rest } = record;
      const written = await putIfAbsent({
        pk: pk(runId),
        sk: `STEP#${record.statePath}`,
        ...rest,
        ...(output === undefined ? {} : { output: JSON.stringify(output) }),
      });
      if (written) return record;
      const stored = await getStep(runId, record.statePath);
      if (stored === undefined) throw new Error('A step record vanished after a conflicting write.');
      return stored;
    },

    async listSteps(runId) {
      const records: StepRecord[] = [];
      let start: Record<string, unknown> | undefined;
      do {
        const page = await client.send(
          new QueryCommand({
            TableName,
            KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)',
            ExpressionAttributeNames: { '#pk': 'pk', '#sk': 'sk' },
            ExpressionAttributeValues: { ':pk': pk(runId), ':prefix': 'STEP#' },
            ConsistentRead: true,
            ...(start === undefined ? {} : { ExclusiveStartKey: start }),
          }),
          opts(),
        );
        for (const item of page.Items ?? []) records.push(toRecord(StepItemSchema.parse(item)));
        start = page.LastEvaluatedKey;
      } while (start !== undefined);
      return records;
    },

    async putItemsIfAbsent(runId, stepId, items) {
      const body = canonicalJson([...items]);
      let ref: string | undefined;
      if (Buffer.byteLength(body) > INLINE_ITEMS_BYTES) {
        ref = `${payloadObjectPrefix(tenantId, environment, runId)}items/${sha256Hex(body)}.json`;
        await objects.putIfAbsent(ref, body);
      }
      const written = await putIfAbsent({
        pk: pk(runId),
        sk: `ITEMS#${stepId}`,
        ...(ref === undefined ? { items: body } : { itemsRef: ref }),
      });
      if (written) return items;
      const stored = await this.getItems(runId, stepId);
      if (stored === undefined) throw new Error('The items of a foreach vanished after a conflicting write.');
      return stored;
    },

    async getItems(runId, stepId) {
      const item = await get(runId, `ITEMS#${stepId}`);
      if (item === undefined) return undefined;
      const parsed = z.object({ items: z.string().optional(), itemsRef: z.string().optional() }).parse(item);
      const text =
        parsed.items ?? (parsed.itemsRef === undefined ? undefined : await objects.getText(parsed.itemsRef));
      if (text === undefined) throw new Error('The items of a foreach are missing.');
      return z.array(JsonValueSchema).parse(JSON.parse(text)) satisfies JsonValue[];
    },

    nextSequence: (runId) => counter(runId, 'SEQ', 'n', 1),

    async generation(runId) {
      const item = await get(runId, 'GEN');
      return item === undefined ? 0 : z.object({ generation: z.int().nonnegative() }).parse(item).generation;
    },

    async advanceGeneration(runId, from) {
      if (!Number.isSafeInteger(from) || from < 0) throw new Error('A generation is a whole number.');
      try {
        await client.send(
          new UpdateCommand({
            TableName,
            Key: { pk: pk(runId), sk: 'GEN' },
            UpdateExpression: 'SET #generation = :next, #expiresAt = :expires',
            // Generation 0 is the absent item; any later one must be the very value the caller used, so a
            // stale caller can neither move it twice nor skip one.
            ConditionExpression:
              from === 0 ? 'attribute_not_exists(#generation) OR #generation = :from' : '#generation = :from',
            ExpressionAttributeNames: { '#generation': 'generation', '#expiresAt': 'expiresAt' },
            ExpressionAttributeValues: { ':from': from, ':next': from + 1, ':expires': expiresAt() },
          }),
          opts(),
        );
        return from + 1;
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException) return this.generation(runId);
        throw error;
      }
    },

    async budget(runId) {
      const item = await get(runId, 'COST');
      const parsed = z
        .object({ spentMicroUsd: z.number().default(0), reservedMicroUsd: z.number().default(0) })
        .parse(item ?? {});
      return { spentMicroUsd: parsed.spentMicroUsd, reservedMicroUsd: Math.max(0, parsed.reservedMicroUsd) };
    },

    async reserveBudget(runId, microUsd, limitMicroUsd) {
      try {
        await client.send(
          new UpdateCommand({
            TableName,
            Key: { pk: pk(runId), sk: 'COST' },
            UpdateExpression:
              'SET #spent = if_not_exists(#spent, :zero) ADD #reserved :amount, #committed :amount',
            // A condition cannot add two attributes, so `#committed` keeps spent plus reserved as one running
            // total; one conditional update checks and reserves atomically, whatever runs concurrently.
            ConditionExpression: 'attribute_not_exists(#committed) OR #committed <= :ceiling',
            ExpressionAttributeNames: {
              '#spent': 'spentMicroUsd',
              '#reserved': 'reservedMicroUsd',
              '#committed': 'committedMicroUsd',
            },
            ExpressionAttributeValues: {
              ':zero': 0,
              ':amount': microUsd,
              ':ceiling': limitMicroUsd - microUsd,
            },
          }),
          opts(),
        );
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException) return false;
        throw error;
      }
      return true;
    },

    async settleBudget(runId, reservedMicroUsd, spentMicroUsd) {
      await client.send(
        new UpdateCommand({
          TableName,
          Key: { pk: pk(runId), sk: 'COST' },
          UpdateExpression: 'ADD #reserved :release, #spent :spent, #committed :delta',
          ExpressionAttributeNames: {
            '#spent': 'spentMicroUsd',
            '#reserved': 'reservedMicroUsd',
            '#committed': 'committedMicroUsd',
          },
          ExpressionAttributeValues: {
            ':release': -reservedMicroUsd,
            ':spent': spentMicroUsd,
            ':delta': spentMicroUsd - reservedMicroUsd,
          },
        }),
        opts(),
      );
    },

    markOnce: (runId, marker) => putIfAbsent({ pk: pk(runId), sk: `MARK#${marker}` }),

    async hasMarker(runId, marker) {
      return (await get(runId, `MARK#${marker}`)) !== undefined;
    },

    async auditHead(runId) {
      const item = await get(runId, 'AUDIT');
      if (item === undefined) return undefined;
      return AuditRecordSchema.parse(JSON.parse(z.object({ record: z.string() }).parse(item).record));
    },

    async advanceAuditHead(runId, record: AuditRecord, previousIndex) {
      try {
        await client.send(
          new PutCommand({
            TableName,
            Item: {
              pk: pk(runId),
              sk: 'AUDIT',
              index: record.index,
              record: JSON.stringify(record),
              expiresAt: expiresAt(),
            },
            ConditionExpression:
              previousIndex === undefined ? 'attribute_not_exists(#sk)' : '#index = :previous',
            ExpressionAttributeNames: previousIndex === undefined ? { '#sk': 'sk' } : { '#index': 'index' },
            ...(previousIndex === undefined
              ? {}
              : { ExpressionAttributeValues: { ':previous': previousIndex } }),
          }),
          opts(),
        );
        return true;
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException) return false;
        throw error;
      }
    },
  };
}
