import type { Money as MoneyValue } from '@bosun/contracts';
import { formatCost, formatDurationMs, formatMoney, NOT_MEASURED } from './format.ts';

/** An amount of money, from integer minor units. */
export function Money({ value }: { value: MoneyValue | undefined }) {
  return <span className="value">{value === undefined ? NOT_MEASURED : formatMoney(value)}</span>;
}

/** Platform cost, from millionths of a US dollar. */
export function Cost({ microUsd }: { microUsd: number | undefined }) {
  return <span className="value">{formatCost(microUsd)}</span>;
}

/** A length of time, from milliseconds. */
export function Duration({ ms }: { ms: number | undefined }) {
  return <span className="value">{formatDurationMs(ms)}</span>;
}
