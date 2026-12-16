import type {
  DurableCounter,
  LedgerEntry,
  LedgerState,
  PolicyDecisionRecord,
  RecordedCallAnswer,
  RecordedCallObject,
  RunId,
} from '@bosun/contracts';
import { type Clock, type CounterRef, type CounterReservation, type LedgerKey, sha256Hex } from '@bosun/core';
import type { LedgerAccess, ObjectAccess } from '../../src/ports.ts';

/**
 * In-memory versions of the interceptor's stores, with the semantics of the DynamoDB and S3 adapters:
 * every method is atomic, a condition that does not hold is a return value, and a fault can be injected to
 * prove that the interceptors fail closed.
 */

export class FakeClock implements Clock {
  private millis: number;
  constructor(start = '2026-12-13T10:15:00.000Z') {
    this.millis = Date.parse(start);
  }
  now(): Date {
    return new Date(this.millis);
  }
  advanceSeconds(seconds: number): void {
    this.millis += seconds * 1000;
  }
}

export type Fault = 'none' | 'error' | 'hang';

const entryId = (key: LedgerKey): string => `${key.tenantId}#${key.environment}#${key.idempotencyKey}`;
const counterId = (ref: CounterRef): string => `${ref.tenantId}#${ref.environment}#${ref.runId}#${ref.tool}`;

export class MemoryLedger {
  readonly entries = new Map<string, { entry: LedgerEntry; claimTag: string }>();
  readonly counters = new Map<string, DurableCounter>();
  readonly reservations = new Map<string, { count: number; sumMinor: number }>();
  readonly nonces = new Map<string, string>();
  fault: Fault = 'none';
  /** Calls made, by method, to show what a refusal did not touch. */
  readonly calls: string[] = [];

  private async gate(method: string, signal: AbortSignal): Promise<void> {
    this.calls.push(method);
    if (this.fault === 'error') throw new Error('ProvisionedThroughputExceededException');
    if (this.fault === 'hang') {
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
  }

  access(claimTag: string, signal: AbortSignal): LedgerAccess {
    const gate = (method: string): Promise<void> => this.gate(method, signal);
    return {
      getEntry: async (key) => {
        await gate('getEntry');
        return this.entries.get(entryId(key))?.entry;
      },
      readClaim: async (key) => {
        await gate('readClaim');
        const stored = this.entries.get(entryId(key));
        return stored === undefined ? undefined : { entry: stored.entry, claimTag: stored.claimTag };
      },
      putEntryIfAbsent: async (entry) => {
        await gate('putEntryIfAbsent');
        const id = entryId(entry);
        if (this.entries.has(id)) return false;
        this.entries.set(id, { entry, claimTag });
        return true;
      },
      replaceEntryIf: async (next, expected) => {
        await gate('replaceEntryIf');
        const id = entryId(next);
        const stored = this.entries.get(id);
        if (
          stored === undefined ||
          !expected.states.includes(stored.entry.state) ||
          stored.entry.attempts !== expected.attempts
        ) {
          return false;
        }
        const claims = next.state === 'RESERVED' && next.attempts !== expected.attempts;
        this.entries.set(id, { entry: next, claimTag: claims ? claimTag : stored.claimTag });
        return true;
      },
      getCounter: async (ref) => {
        await gate('getCounter');
        return this.counters.get(counterId(ref));
      },
      reserveCounter: async (reservation: CounterReservation) => {
        await gate('reserveCounter');
        const id = counterId(reservation.ref);
        const rid = `${id}#${reservation.reservationId}`;
        if (this.reservations.has(rid)) return 'already_reserved';
        const current = this.counters.get(id);
        const count = (current?.count ?? 0) + reservation.count;
        const sumMinor = (current?.sumMinor ?? 0) + reservation.sumMinor;
        const { limit } = reservation;
        if (
          (limit.count !== undefined && count > limit.count) ||
          (limit.sumMinor !== undefined && sumMinor > limit.sumMinor)
        ) {
          return 'limit_exceeded';
        }
        this.reservations.set(rid, { count: reservation.count, sumMinor: reservation.sumMinor });
        this.counters.set(id, {
          ...reservation.ref,
          count,
          sumMinor,
          updatedAt: reservation.at,
          expiresAt: reservation.expiresAt,
        });
        return 'reserved';
      },
      releaseCounter: async (release) => {
        await gate('releaseCounter');
        const id = counterId(release.ref);
        const rid = `${id}#${release.reservationId}`;
        const held = this.reservations.get(rid);
        if (held === undefined) return 'not_reserved';
        if (release.ifEntry !== undefined) {
          const stored = this.entries.get(entryId(release.ifEntry.key))?.entry;
          const state: LedgerState | undefined = stored?.state;
          if (state !== release.ifEntry.state || stored?.attempts !== release.ifEntry.attempts)
            return 'entry_changed';
        }
        this.reservations.delete(rid);
        const current = this.counters.get(id);
        if (current !== undefined) {
          this.counters.set(id, {
            ...current,
            count: current.count - held.count,
            sumMinor: current.sumMinor - held.sumMinor,
            updatedAt: release.at,
          });
        }
        return 'released';
      },
      burn: async (use) => {
        await gate('burn');
        const id = `${use.tenantId}#${use.environment}#${use.nonce}`;
        const spent = this.nonces.get(id);
        if (spent !== undefined) return spent === use.usedFor;
        this.nonces.set(id, use.usedFor);
        return true;
      },
    };
  }
}

export class MemoryObjects {
  readonly objects = new Map<string, string>();
  readonly decisions: PolicyDecisionRecord[] = [];
  /** Recorded calls and answers by object key, create-only as in S3. */
  readonly calls = new Map<string, RecordedCallObject>();
  readonly answers = new Map<string, RecordedCallAnswer>();
  fault: Fault = 'none';
  /** A fault of the recordings only: `hang` never answers and ignores the abort signal. */
  recordingFault: Fault = 'none';

  access(tenantPrefix: (runId: RunId) => string): ObjectAccess {
    return {
      putResult: async (runId, body) => {
        if (this.fault === 'error') throw new Error('SlowDown');
        const key = `${tenantPrefix(runId)}results/${sha256Hex(body)}.json`;
        if (!this.objects.has(key)) this.objects.set(key, body);
        return key;
      },
      getResult: async (ref) => {
        if (this.fault === 'error') throw new Error('SlowDown');
        return this.objects.get(ref);
      },
      putDecision: async (record) => {
        if (this.decisions.some((existing) => existing.decisionId === record.decisionId)) return;
        this.decisions.push(record);
      },
      putCall: async (record) => {
        await this.#recordingFault();
        const key = `${tenantPrefix(record.runId)}calls/${record.requestTag}.json`;
        if (!this.calls.has(key)) this.calls.set(key, record);
      },
      putCallAnswer: async (record) => {
        await this.#recordingFault();
        const key = `${tenantPrefix(record.runId)}calls/${record.requestTag}.answer.json`;
        if (!this.answers.has(key)) this.answers.set(key, record);
      },
    };
  }

  async #recordingFault(): Promise<void> {
    if (this.recordingFault === 'error') throw new Error('SlowDown');
    if (this.recordingFault === 'hang') await new Promise<never>(() => undefined);
  }
}
