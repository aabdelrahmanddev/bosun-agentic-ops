/**
 * ISO 6346 container numbers: three owner letters, a category letter (U, J or Z), six digits and a check digit.
 * Letters count from A = 10 and skip every multiple of 11, which is what makes the check digit catch
 * transposed characters.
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

const CONTAINER_NUMBER = /^[A-Z]{3}[UJZ][0-9]{7}$/;

/** The check digit for the first ten characters, or null when they are not letters and digits in the right places. */
export function iso6346CheckDigit(firstTen: string): number | null {
  if (!/^[A-Z]{4}[0-9]{6}$/.test(firstTen)) return null;
  let sum = 0;
  let weight = 1;
  for (const char of firstTen) {
    const value = LETTER_VALUES.get(char) ?? Number(char);
    sum += value * weight;
    weight *= 2;
  }
  return (sum % 11) % 10;
}

export function isValidContainerNumber(value: string): boolean {
  if (!CONTAINER_NUMBER.test(value)) return false;
  return iso6346CheckDigit(value.slice(0, 10)) === Number(value.slice(10));
}
