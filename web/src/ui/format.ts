import type { Money as MoneyValue } from '@bosun/contracts';

/** Shown wherever a value was not recorded. Never a zero (DESIGN.md, "Honest states"). */
export const NOT_MEASURED = 'not measured';

const LOCALE = 'en-GB';

/** `{ amountMinor: 18000, currency: 'EUR' }` reads "€180.00". Minor units are two decimals for EUR and USD. */
export function formatMoney(value: MoneyValue): string {
  return new Intl.NumberFormat(LOCALE, { style: 'currency', currency: value.currency }).format(
    value.amountMinor / 100,
  );
}

/**
 * Platform cost in millionths of a US dollar. Small costs keep four decimals so they do not read as zero. A
 * column of costs passes `fixedDigits`, so every row of it has the same precision.
 */
export function formatCost(microUsd: number | undefined, fixedDigits?: number): string {
  if (microUsd === undefined) {
    return NOT_MEASURED;
  }
  const usd = microUsd / 1_000_000;
  const digits = fixedDigits ?? (usd !== 0 && usd < 1 ? 4 : 2);
  return new Intl.NumberFormat(LOCALE, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(usd);
}

export function formatDurationMs(ms: number | undefined): string {
  if (ms === undefined) {
    return NOT_MEASURED;
  }
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds.toFixed(1)} s`;
  }
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds - minutes * 60);
  if (minutes < 60) {
    return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
  }
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes - hours * 60} min`;
}

const ISO_DURATION = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;

const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? '' : 's'}`;

/** `PT4H` reads "4 hours". A form this does not cover is shown as written. */
export function formatIsoDuration(value: string): string {
  const match = ISO_DURATION.exec(value);
  if (match === null) {
    return value;
  }
  const units = ['day', 'hour', 'minute', 'second'];
  const parts = match
    .slice(1)
    .flatMap((part, index) => (part === undefined ? [] : [plural(Number(part), units[index] ?? '')]));
  return parts.length === 0 ? value : parts.join(' ');
}

export function formatDateTime(iso: string | undefined): string {
  if (iso === undefined) {
    return NOT_MEASURED;
  }
  return new Intl.DateTimeFormat(LOCALE, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));
}

export function formatTime(iso: string): string {
  return new Intl.DateTimeFormat(LOCALE, { timeStyle: 'medium' }).format(new Date(iso));
}

/**
 * `tms___postCharge` reads "Post charge": what the call does, in words. The system it belongs to is said
 * where it matters (a connection's card); the exact name is in the policy text and the JSON.
 */
export function toolLabel(mcpName: string): string {
  const at = mcpName.indexOf('___');
  const words = (at < 0 ? mcpName : mcpName.slice(at + 3))
    .replaceAll(/(?<=[a-z0-9])(?=[A-Z])/g, ' ')
    .toLowerCase();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/**
 * The tail of a run id: its random part, enough to tell runs of one workflow apart in a list. The full id is
 * on the run's own page.
 */
export function shortRunId(runId: string): string {
  return runId.slice(-6).toLowerCase();
}

/** The first twelve characters of a hash, enough to compare two by eye. The full value is in the title. */
export function shortHash(hash: string): string {
  return hash.slice(0, 12);
}

/** `ops-approver` reads "ops approver". */
export function roleLabel(role: string): string {
  return role.replaceAll('-', ' ');
}

/** `containerNo` reads "Container no": the name of an argument, in words. */
export function fieldLabel(name: string): string {
  const words = name.replaceAll(/(?<=[a-z0-9])(?=[A-Z])/g, ' ').toLowerCase();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

const AND_LIST = new Intl.ListFormat(LOCALE, { style: 'long', type: 'conjunction' });

/** `['a', 'b', 'c']` reads "a, b and c". */
export function listWords(items: readonly string[]): string {
  return AND_LIST.format(items);
}
