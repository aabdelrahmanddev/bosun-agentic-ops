import { type Money, PlatformError } from '@bosun/contracts';

/** ISO 4217 currencies whose minor unit is not a hundredth. Every other currency has two decimals. */
const MINOR_UNIT_DIGITS: Readonly<Record<string, number>> = {
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  ISK: 0,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  PYG: 0,
  RWF: 0,
  UGX: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
  BHD: 3,
  IQD: 3,
  JOD: 3,
  KWD: 3,
  LYD: 3,
  OMR: 3,
  TND: 3,
};

/**
 * Writes an amount for a person: `180.00 EUR`. Digits are moved as text, so no float is ever involved.
 * For display only; nothing parses it back.
 */
export function formatMoney(money: Money): string {
  if (!Number.isSafeInteger(money.amountMinor)) {
    throw new PlatformError('validation', 'An amount must be a whole number of minor units.');
  }
  const digits = MINOR_UNIT_DIGITS[money.currency] ?? 2;
  const sign = money.amountMinor < 0 ? '-' : '';
  const text = String(Math.abs(money.amountMinor)).padStart(digits + 1, '0');
  const whole = text.slice(0, text.length - digits);
  const fraction = digits === 0 ? '' : `.${text.slice(text.length - digits)}`;
  return `${sign}${whole}${fraction} ${money.currency}`;
}
