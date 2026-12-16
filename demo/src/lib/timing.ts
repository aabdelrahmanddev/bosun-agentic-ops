/**
 * The eight stages of the script (`SYSTEM_DESIGN.md` §13.3) with the time each may take on stage. The
 * budgets are the script's targets; the runner prints the measured time against them, and the evidence file
 * keeps both, so rehearsals show which stage needs work.
 */

export const DEMO_STAGES = [
  { number: 1, name: 'Connect', budgetSeconds: 4 * 60 },
  { number: 2, name: 'Ontology', budgetSeconds: 5 * 60 },
  { number: 3, name: 'Context graph', budgetSeconds: 4 * 60 },
  { number: 4, name: 'Workflow', budgetSeconds: 5 * 60 },
  { number: 5, name: 'Agents', budgetSeconds: 3 * 60 },
  { number: 6, name: 'Policies', budgetSeconds: 8 * 60 },
  { number: 7, name: 'Live run', budgetSeconds: 8 * 60 },
  { number: 8, name: 'Observe and improve', budgetSeconds: 5 * 60 },
] as const;

export type StageNumber = (typeof DEMO_STAGES)[number]['number'];
export const FIRST_STAGE: StageNumber = 1;
export const LAST_STAGE: StageNumber = 8;

export function isStageNumber(value: number): value is StageNumber {
  return DEMO_STAGES.some((stage) => stage.number === value);
}

export function stageInfo(number: StageNumber): (typeof DEMO_STAGES)[number] {
  const found = DEMO_STAGES.find((stage) => stage.number === number);
  if (found === undefined) throw new Error(`No stage ${number}.`);
  return found;
}

/** `m:ss`, the way a presenter reads a clock. */
export function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.round(milliseconds / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export interface BudgetReading {
  readonly within: boolean;
  /** Positive when over the budget. */
  readonly overByMs: number;
  readonly text: string;
}

/** "3:12 of 4:00" or "5:40 of 5:00, 0:40 over". */
export function againstBudget(elapsedMs: number, budgetSeconds: number): BudgetReading {
  const budgetMs = budgetSeconds * 1000;
  const overByMs = elapsedMs - budgetMs;
  const within = overByMs <= 0;
  const text = within
    ? `${formatDuration(elapsedMs)} of ${formatDuration(budgetMs)}`
    : `${formatDuration(elapsedMs)} of ${formatDuration(budgetMs)}, ${formatDuration(overByMs)} over`;
  return { within, overByMs: Math.max(0, overByMs), text };
}

/** The script's total for a range of stages, in seconds. */
export function budgetFor(from: StageNumber, to: StageNumber): number {
  return DEMO_STAGES.filter((stage) => stage.number >= from && stage.number <= to).reduce(
    (sum, stage) => sum + stage.budgetSeconds,
    0,
  );
}
