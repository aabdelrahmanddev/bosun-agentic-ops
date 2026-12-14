import { ConditionalCheckFailedException, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import {
  type DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  approvalNonceSortKey,
  type DurableCounter,
  DurableCounterSchema,
  durableCounterSortKey,
  type LedgerEntry,
  LedgerEntrySchema,
  type LedgerState,
  ledgerEntrySortKey,
  ledgerPartitionKey,
} from '@bosun/contracts';
import type { CounterRef, CounterReservation, LedgerKey } from '@bosun/core';
import { z } from 'zod';
import type { LedgerAccess } from '../ports.ts';

/**
 * The ledger table on DynamoDB (§6.3), behind core's `LedgerStore` and `NonceStore` ports, with the
 * conditional writes the protocol assumes. Keys follow `libs/contracts/src/ledger.ts`: the partition key is
 * `<tenant>#<environment>`, which the tenant session's `dynamodb:LeadingKeys` condition holds to the session's
 * tenant, so this code cannot reach another tenant's items even by mistake.
 *
 * Items in one partition:
 * - `IDEM#<key>`: a ledger entry, plus `claimTag`, the request that claimed its current attempt.
 * - `CTR#<run>#<tool>`: a durable counter.
 * - `RSV#<run>#<tool>#<key>`: one reservation held against that counter, so reserving twice counts once.
 * - `NONCE#<nonce>`: a burned approval-token nonce, with what it was spent on.
 *
 * Every call carries the caller's abort signal and its own time-out. A condition that does not hold is a
 * return value; anything else is thrown, and core turns that into a refusal.
 */

const PK = 'pk';
const SK = 'sk';
const CALL_TIMEOUT_MS = 2000;

function reservationSortKey(ref: CounterRef, reservationId: string): string {
  return `RSV#${ref.runId}#${ref.tool}#${reservationId}`;
}

const ReservationSchema = z.object({ count: z.int(), sumMinor: z.int() });
const ClaimSchema = z.object({ claimTag: z.string().optional() });

/** Why each item of a cancelled transaction failed, in the order of the items. */
function cancellationCodes(error: TransactionCanceledException): readonly (string | undefined)[] {
  return (error.CancellationReasons ?? []).map((reason) => reason.Code);
}

/** The largest value a counter may hold before adding `add`, or `undefined` for no bound. */
function ceiling(bound: number | undefined, add: number): number | undefined {
  return bound === undefined ? undefined : bound - add;
}

export interface DynamoLedgerOptions {
  readonly client: DynamoDBDocumentClient;
  readonly tableName: string;
  /** The request on whose behalf entries are claimed. */
  readonly claimTag: string;
  readonly signal: AbortSignal;
  readonly callTimeoutMs?: number;
}

/** Every field of a ledger entry, so a replace can remove the optional ones the new entry leaves out. */
const LEDGER_ENTRY_FIELDS = Object.keys(LedgerEntrySchema.shape) as readonly (keyof LedgerEntry)[];

export function dynamoLedger(options: DynamoLedgerOptions): LedgerAccess {
  const { client, tableName: TableName, claimTag } = options;
  const abortSignal = (): AbortSignal =>
    AbortSignal.any([options.signal, AbortSignal.timeout(options.callTimeoutMs ?? CALL_TIMEOUT_MS)]);
  const opts = (): { abortSignal: AbortSignal } => ({ abortSignal: abortSignal() });

  const entryKey = (key: LedgerKey) => ({
    [PK]: ledgerPartitionKey(key.tenantId, key.environment),
    [SK]: ledgerEntrySortKey(key.idempotencyKey),
  });
  const counterKey = (ref: CounterRef) => ({
    [PK]: ledgerPartitionKey(ref.tenantId, ref.environment),
    [SK]: durableCounterSortKey(ref.runId, ref.tool),
  });

  const readRaw = async (key: LedgerKey): Promise<Record<string, unknown> | undefined> => {
    const output = await client.send(
      new GetCommand({ TableName, Key: entryKey(key), ConsistentRead: true }),
      opts(),
    );
    return output.Item;
  };

  const getEntry = async (key: LedgerKey): Promise<LedgerEntry | undefined> => {
    const item = await readRaw(key);
    return item === undefined ? undefined : LedgerEntrySchema.parse(item);
  };

  return {
    getEntry,

    async readClaim(key) {
      const item = await readRaw(key);
      if (item === undefined) return undefined;
      const { claimTag: stored } = ClaimSchema.parse(item);
      return { entry: LedgerEntrySchema.parse(item), ...(stored === undefined ? {} : { claimTag: stored }) };
    },

    async putEntryIfAbsent(entry) {
      try {
        await client.send(
          new PutCommand({
            TableName,
            Item: { ...entryKey(entry), ...LedgerEntrySchema.parse(entry), claimTag },
            ConditionExpression: 'attribute_not_exists(#sk)',
            ExpressionAttributeNames: { '#sk': SK },
          }),
          opts(),
        );
        return true;
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException) return false;
        throw error;
      }
    },

    async replaceEntryIf(next, expected) {
      const entry = LedgerEntrySchema.parse(next);
      // A write that starts a new attempt is a claim: it records this request as the attempt's owner. Every
      // other transition keeps the claim of the attempt it settles.
      const claims = entry.state === 'RESERVED' && entry.attempts !== expected.attempts;
      const fields: Record<string, unknown> = { ...entry, ...(claims ? { claimTag } : {}) };
      const names: Record<string, string> = { '#sk': SK, '#state': 'state', '#attempts': 'attempts' };
      const values: Record<string, unknown> = { ':attempts': expected.attempts };
      const sets: string[] = [];
      Object.entries(fields).forEach(([name, value], index) => {
        names[`#f${index}`] = name;
        values[`:f${index}`] = value;
        sets.push(`#f${index} = :f${index}`);
      });
      // A replace is a whole entry: every field the schema knows and `next` leaves out is removed from the item,
      // as the memory ledger drops it. Listing the optional fields by hand once left `resendOf` behind on a
      // fresh claim after a definite failure, so the two ledgers disagreed.
      const removed = LEDGER_ENTRY_FIELDS.filter((name) => entry[name] === undefined);
      removed.forEach((name, index) => {
        names[`#r${index}`] = name;
      });
      const states = expected.states.map((state: LedgerState, index) => {
        values[`:s${index}`] = state;
        return `:s${index}`;
      });
      try {
        await client.send(
          new UpdateCommand({
            TableName,
            Key: entryKey(entry),
            UpdateExpression: `SET ${sets.join(', ')}${removed.length === 0 ? '' : ` REMOVE ${removed.map((_name, index) => `#r${index}`).join(', ')}`}`,
            ConditionExpression: `attribute_exists(#sk) AND #state IN (${states.join(', ')}) AND #attempts = :attempts`,
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values,
          }),
          opts(),
        );
        return true;
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException) return false;
        throw error;
      }
    },

    async getCounter(ref): Promise<DurableCounter | undefined> {
      const output = await client.send(
        new GetCommand({ TableName, Key: counterKey(ref), ConsistentRead: true }),
        opts(),
      );
      return output.Item === undefined ? undefined : DurableCounterSchema.parse(output.Item);
    },

    async reserveCounter(reservation: CounterReservation) {
      const { ref, limit } = reservation;
      const maxCount = ceiling(limit.count, reservation.count);
      const maxSum = ceiling(limit.sumMinor, reservation.sumMinor);
      if ((maxCount !== undefined && maxCount < 0) || (maxSum !== undefined && maxSum < 0)) {
        // Unless this exact reservation is already held, the call alone passes the limit.
        const held = await client.send(
          new GetCommand({
            TableName,
            Key: { [PK]: counterKey(ref)[PK], [SK]: reservationSortKey(ref, reservation.reservationId) },
            ConsistentRead: true,
          }),
          opts(),
        );
        return held.Item === undefined ? 'limit_exceeded' : 'already_reserved';
      }
      const conditions: string[] = [];
      const values: Record<string, unknown> = {
        ':count': reservation.count,
        ':sum': reservation.sumMinor,
        ':tenant': ref.tenantId,
        ':environment': ref.environment,
        ':run': ref.runId,
        ':tool': ref.tool,
        ':at': reservation.at,
        ':expires': reservation.expiresAt,
      };
      if (maxCount !== undefined) {
        conditions.push('(attribute_not_exists(#count) OR #count <= :maxCount)');
        values[':maxCount'] = maxCount;
      }
      if (maxSum !== undefined) {
        conditions.push('(attribute_not_exists(#sum) OR #sum <= :maxSum)');
        values[':maxSum'] = maxSum;
      }
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName,
                  Item: {
                    [PK]: counterKey(ref)[PK],
                    [SK]: reservationSortKey(ref, reservation.reservationId),
                    count: reservation.count,
                    sumMinor: reservation.sumMinor,
                    at: reservation.at,
                    expiresAt: reservation.expiresAt,
                  },
                  ConditionExpression: 'attribute_not_exists(#sk)',
                  ExpressionAttributeNames: { '#sk': SK },
                },
              },
              {
                Update: {
                  TableName,
                  Key: counterKey(ref),
                  UpdateExpression:
                    'ADD #count :count, #sum :sum SET #tenant = :tenant, #environment = :environment, #run = :run, #tool = :tool, #updatedAt = :at, #expiresAt = :expires',
                  ...(conditions.length === 0 ? {} : { ConditionExpression: conditions.join(' AND ') }),
                  // Every name is a placeholder, so no attribute can collide with a DynamoDB reserved word.
                  ExpressionAttributeNames: {
                    '#count': 'count',
                    '#sum': 'sumMinor',
                    '#tenant': 'tenantId',
                    '#environment': 'environment',
                    '#run': 'runId',
                    '#tool': 'tool',
                    '#updatedAt': 'updatedAt',
                    '#expiresAt': 'expiresAt',
                  },
                  ExpressionAttributeValues: values,
                },
              },
            ],
          }),
          opts(),
        );
        return 'reserved';
      } catch (error) {
        if (!(error instanceof TransactionCanceledException)) throw error;
        const [reservationCode, counterCode] = cancellationCodes(error);
        if (reservationCode === 'ConditionalCheckFailed') return 'already_reserved';
        if (counterCode === 'ConditionalCheckFailed') return 'limit_exceeded';
        throw error;
      }
    },

    async releaseCounter(release) {
      const { ref } = release;
      const reservationKey = {
        [PK]: counterKey(ref)[PK],
        [SK]: reservationSortKey(ref, release.reservationId),
      };
      const held = await client.send(
        new GetCommand({ TableName, Key: reservationKey, ConsistentRead: true }),
        opts(),
      );
      if (held.Item === undefined) return 'not_reserved';
      const amounts = ReservationSchema.parse(held.Item);
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Delete: {
                  TableName,
                  Key: reservationKey,
                  ConditionExpression: 'attribute_exists(#sk)',
                  ExpressionAttributeNames: { '#sk': SK },
                },
              },
              {
                Update: {
                  TableName,
                  Key: counterKey(ref),
                  UpdateExpression: 'ADD #count :count, #sum :sum SET #updatedAt = :at',
                  ExpressionAttributeNames: {
                    '#count': 'count',
                    '#sum': 'sumMinor',
                    '#updatedAt': 'updatedAt',
                  },
                  ExpressionAttributeValues: {
                    ':count': -amounts.count,
                    ':sum': -amounts.sumMinor,
                    ':at': release.at,
                  },
                },
              },
              ...(release.ifEntry === undefined
                ? []
                : [
                    {
                      ConditionCheck: {
                        TableName,
                        Key: entryKey(release.ifEntry.key),
                        ConditionExpression: '#state = :state AND #attempts = :attempts',
                        ExpressionAttributeNames: { '#state': 'state', '#attempts': 'attempts' },
                        ExpressionAttributeValues: {
                          ':state': release.ifEntry.state,
                          ':attempts': release.ifEntry.attempts,
                        },
                      },
                    },
                  ]),
            ],
          }),
          opts(),
        );
        return 'released';
      } catch (error) {
        if (!(error instanceof TransactionCanceledException)) throw error;
        const [reservationCode, , entryCode] = cancellationCodes(error);
        if (reservationCode === 'ConditionalCheckFailed') return 'not_reserved';
        if (entryCode === 'ConditionalCheckFailed') return 'entry_changed';
        throw error;
      }
    },

    async burn(use) {
      const Key = {
        [PK]: ledgerPartitionKey(use.tenantId, use.environment),
        [SK]: approvalNonceSortKey(use.nonce),
      };
      try {
        await client.send(
          new PutCommand({
            TableName,
            Item: { ...Key, usedFor: use.usedFor, expiresAt: use.expiresAt },
            // Unused, or already burned for this very call (the same call delivered again).
            ConditionExpression: 'attribute_not_exists(#sk) OR #usedFor = :usedFor',
            ExpressionAttributeNames: { '#sk': SK, '#usedFor': 'usedFor' },
            ExpressionAttributeValues: { ':usedFor': use.usedFor },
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
