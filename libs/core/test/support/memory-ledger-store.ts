import type { DurableCounter, LedgerEntry, LedgerState } from '@bosun/contracts';
import type { CounterRef, CounterReservation, LedgerKey, LedgerStore } from '../../src/index.ts';

/**
 * An in-memory `LedgerStore` with the semantics of the DynamoDB table: every method is atomic and a
 * condition that does not hold is a return value. It lives under `test/` only; the production store is the
 * interceptor's.
 *
 * `beforeOperation` runs before each method touches the data. The property tests use it to suspend a caller
 * between any two store operations, and to make the store fail.
 */
export class MemoryLedgerStore implements LedgerStore {
  private readonly entries = new Map<string, LedgerEntry>();
  private readonly counters = new Map<string, DurableCounter>();
  private readonly reservations = new Map<string, { count: number; sumMinor: number }>();
  beforeOperation: (operation: string) => Promise<void> = () => Promise.resolve();

  private static entryKey(key: LedgerKey): string {
    return `${key.tenantId}#${key.environment}#${key.idempotencyKey}`;
  }

  private static counterKey(ref: CounterRef): string {
    return `${ref.tenantId}#${ref.environment}#${ref.runId}#${ref.tool}`;
  }

  async getEntry(key: LedgerKey): Promise<LedgerEntry | undefined> {
    await this.beforeOperation('getEntry');
    const entry = this.entries.get(MemoryLedgerStore.entryKey(key));
    return entry === undefined ? undefined : structuredClone(entry);
  }

  async putEntryIfAbsent(entry: LedgerEntry): Promise<boolean> {
    await this.beforeOperation('putEntryIfAbsent');
    const key = MemoryLedgerStore.entryKey(entry);
    if (this.entries.has(key)) return false;
    this.entries.set(key, structuredClone(entry));
    return true;
  }

  async replaceEntryIf(
    next: LedgerEntry,
    expected: { readonly states: readonly LedgerState[]; readonly attempts: number },
  ): Promise<boolean> {
    await this.beforeOperation('replaceEntryIf');
    const key = MemoryLedgerStore.entryKey(next);
    const held = this.entries.get(key);
    if (held === undefined || !expected.states.includes(held.state) || held.attempts !== expected.attempts) {
      return false;
    }
    this.entries.set(key, structuredClone(next));
    return true;
  }

  async getCounter(ref: CounterRef): Promise<DurableCounter | undefined> {
    await this.beforeOperation('getCounter');
    const counter = this.counters.get(MemoryLedgerStore.counterKey(ref));
    return counter === undefined ? undefined : { ...counter };
  }

  async reserveCounter(
    reservation: CounterReservation,
  ): Promise<'reserved' | 'already_reserved' | 'limit_exceeded'> {
    await this.beforeOperation('reserveCounter');
    const key = MemoryLedgerStore.counterKey(reservation.ref);
    const reservationKey = `${key}#${reservation.reservationId}`;
    if (this.reservations.has(reservationKey)) return 'already_reserved';
    const held = this.counters.get(key);
    const count = (held?.count ?? 0) + reservation.count;
    const sumMinor = (held?.sumMinor ?? 0) + reservation.sumMinor;
    const { limit } = reservation;
    if (limit.count !== undefined && count > limit.count) return 'limit_exceeded';
    if (limit.sumMinor !== undefined && sumMinor > limit.sumMinor) return 'limit_exceeded';
    this.reservations.set(reservationKey, { count: reservation.count, sumMinor: reservation.sumMinor });
    this.counters.set(key, {
      ...reservation.ref,
      count,
      sumMinor,
      updatedAt: reservation.at,
      expiresAt: reservation.expiresAt,
    });
    return 'reserved';
  }

  async releaseCounter(release: {
    readonly ref: CounterRef;
    readonly reservationId: string;
    readonly at: string;
    readonly ifEntry?: { readonly key: LedgerKey; readonly state: LedgerState; readonly attempts: number };
  }): Promise<'released' | 'not_reserved' | 'entry_changed'> {
    await this.beforeOperation('releaseCounter');
    if (release.ifEntry !== undefined) {
      const entry = this.entries.get(MemoryLedgerStore.entryKey(release.ifEntry.key));
      if (entry?.state !== release.ifEntry.state || entry.attempts !== release.ifEntry.attempts) {
        return 'entry_changed';
      }
    }
    const key = MemoryLedgerStore.counterKey(release.ref);
    const reservationKey = `${key}#${release.reservationId}`;
    const reserved = this.reservations.get(reservationKey);
    const held = this.counters.get(key);
    if (reserved === undefined || held === undefined) return 'not_reserved';
    this.reservations.delete(reservationKey);
    this.counters.set(key, {
      ...held,
      count: held.count - reserved.count,
      sumMinor: held.sumMinor - reserved.sumMinor,
      updatedAt: release.at,
    });
    return 'released';
  }

  /** Every entry, for assertions. */
  allEntries(): LedgerEntry[] {
    return [...this.entries.values()].map((entry) => structuredClone(entry));
  }
}
