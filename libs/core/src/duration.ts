import { PlatformError } from '@bosun/contracts';

const DURATION = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;

/**
 * Seconds in an ISO-8601 duration made of weeks, days, hours, minutes and whole seconds (`PT72H`, `P2DT12H`).
 *
 * Years and months are refused: their length depends on the calendar, and a deadline or an approval expiry
 * must mean the same number of seconds on every run.
 */
export function parseIsoDurationSeconds(text: string): number {
  const match = DURATION.exec(text);
  if (match === null || text === 'P' || text.endsWith('T')) {
    throw new PlatformError(
      'validation',
      `"${text}" is not a supported duration. Use weeks, days, hours, minutes and whole seconds, for example PT72H.`,
    );
  }
  const [, weeks, days, hours, minutes, seconds] = match;
  const total =
    Number(weeks ?? 0) * 604_800 +
    Number(days ?? 0) * 86_400 +
    Number(hours ?? 0) * 3_600 +
    Number(minutes ?? 0) * 60 +
    Number(seconds ?? 0);
  if (!Number.isSafeInteger(total)) {
    throw new PlatformError('validation', `The duration "${text}" is too long.`);
  }
  return total;
}
