/**
 * ISO 6346 container numbers: four letters (three for the owner and one for the equipment category), six
 * digits and a check digit.
 *
 * The check digit: each of the first ten characters has a value (a digit is itself; letters count from
 * A = 10 and skip 11, 22 and 33, the multiples of the modulus), the value at position i from the left is
 * multiplied by 2^i, and the sum modulo 11, then modulo 10, is the digit. Skipping the multiples of 11 is
 * what lets the digit catch a single wrong letter.
 */

const LETTER_VALUES: ReadonlyMap<string, number> = (() => {
  const values = new Map<string, number>();
  let value = 10;
  for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    if (value % 11 === 0) value += 1;
    values.set(letter, value);
    value += 1;
  }
  return values;
})();

const FIRST_TEN = /^[A-Z]{4}[0-9]{6}$/;
const CONTAINER_NUMBER = /^[A-Z]{4}[0-9]{7}$/;

/** The check digit for the first ten characters, or `undefined` when they are not four letters and six digits. */
export function iso6346CheckDigit(firstTen: string): number | undefined {
  if (!FIRST_TEN.test(firstTen)) return undefined;
  let sum = 0;
  let weight = 1;
  for (const character of firstTen) {
    sum += (LETTER_VALUES.get(character) ?? Number(character)) * weight;
    weight *= 2;
  }
  return (sum % 11) % 10;
}

export type ContainerNumberCheck =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: 'format' | 'check_digit'; readonly expected?: number };

/** Checks form and check digit. The number must already be upper case without spaces: nothing is normalised. */
export function checkContainerNumber(containerNo: string): ContainerNumberCheck {
  if (!CONTAINER_NUMBER.test(containerNo)) return { valid: false, reason: 'format' };
  const expected = iso6346CheckDigit(containerNo.slice(0, 10));
  if (expected === undefined) return { valid: false, reason: 'format' };
  return expected === Number(containerNo.charAt(10))
    ? { valid: true }
    : { valid: false, reason: 'check_digit', expected };
}
