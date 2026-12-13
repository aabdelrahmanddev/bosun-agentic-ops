import type { AuditRecord, JsonValue, RunId } from '@bosun/contracts';
import type { BudgetState, StepRecord, StepStore } from '../../src/ports.ts';

/** An in-memory step store with the DynamoDB adapter's semantics: first writer wins, conditional reserve. */

export class MemoryStepStore implements StepStore {
  readonly steps = new Map<string, StepRecord>();
  readonly items = new Map<string, readonly JsonValue[]>();
  readonly markers = new Set<string>();
  readonly generations = new Map<RunId, number>();
  sequence = 0;
  cost: BudgetState = { spentMicroUsd: 0, reservedMicroUsd: 0 };
  head: AuditRecord | undefined;

  async getStep(runId: RunId, statePath: string) {
    return this.steps.get(`${runId}#${statePath}`);
  }
  async putStepIfAbsent(runId: RunId, record: StepRecord) {
    const key = `${runId}#${record.statePath}`;
    const existing = this.steps.get(key);
    if (existing !== undefined) return existing;
    this.steps.set(key, record);
    return record;
  }
  async listSteps(runId: RunId) {
    return [...this.steps.entries()]
      .filter(([key]) => key.startsWith(`${runId}#`))
      .map(([, record]) => record);
  }
  async putItemsIfAbsent(runId: RunId, stepId: string, items: readonly JsonValue[]) {
    const key = `${runId}#${stepId}`;
    const existing = this.items.get(key);
    if (existing !== undefined) return existing;
    this.items.set(key, items);
    return items;
  }
  async getItems(runId: RunId, stepId: string) {
    return this.items.get(`${runId}#${stepId}`);
  }
  async nextSequence() {
    this.sequence += 1;
    return this.sequence;
  }
  async generation(runId: RunId) {
    return this.generations.get(runId) ?? 0;
  }
  /** Successful moves of a generation, to show that concurrent callers moved it once. */
  generationMoves = 0;
  async advanceGeneration(runId: RunId, from: number) {
    const current = this.generations.get(runId) ?? 0;
    if (current !== from) return current;
    this.generations.set(runId, from + 1);
    this.generationMoves += 1;
    return from + 1;
  }
  async budget() {
    return this.cost;
  }
  async reserveBudget(_runId: RunId, microUsd: number, limitMicroUsd: number) {
    if (this.cost.spentMicroUsd + this.cost.reservedMicroUsd + microUsd > limitMicroUsd) return false;
    this.cost = { ...this.cost, reservedMicroUsd: this.cost.reservedMicroUsd + microUsd };
    return true;
  }
  async settleBudget(_runId: RunId, reservedMicroUsd: number, spentMicroUsd: number) {
    this.cost = {
      spentMicroUsd: this.cost.spentMicroUsd + spentMicroUsd,
      reservedMicroUsd: this.cost.reservedMicroUsd - reservedMicroUsd,
    };
  }
  async markOnce(runId: RunId, marker: string) {
    const key = `${runId}#${marker}`;
    if (this.markers.has(key)) return false;
    this.markers.add(key);
    return true;
  }
  async hasMarker(runId: RunId, marker: string) {
    return this.markers.has(`${runId}#${marker}`);
  }
  async auditHead() {
    return this.head;
  }
  async advanceAuditHead(_runId: RunId, record: AuditRecord, previousIndex: number | undefined) {
    if (this.head?.index !== previousIndex) return false;
    this.head = record;
    return true;
  }
}
