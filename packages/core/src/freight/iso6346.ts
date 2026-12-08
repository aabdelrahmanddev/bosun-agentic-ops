/**
 * ISO 6346 container identification: 3-letter owner code, equipment category (U/J/Z/R),
 * 6-digit serial number and a check digit computed modulo 11.
 * Used by the manifest validation rules: a deterministic check that never needs an LLM.
 */
const LETTER_VALUES: Record<string, number> = (() => {
  const map: Record<string, number> = {};
  let v = 10;
  for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    if (v % 11 === 0) v++; // values 11, 22, 33 are skipped
    map[ch] = v++;
  }
  return map;
})();

export function iso6346CheckDigit(first10: string): number {
  const s = first10.toUpperCase();
  if (!/^[A-Z]{4}\d{6}$/.test(s)) throw new Error(`Not a container prefix: ${first10}`);
  let sum = 0;
  for (let i = 0; i < 10; i++) {
    const ch = s[i];
    const value = /[A-Z]/.test(ch) ? LETTER_VALUES[ch] : Number(ch);
    sum += value * 2 ** i;
  }
  return (sum % 11) % 10;
}

export function isValidContainerNumber(id: string): boolean {
  const s = (id ?? '').replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{3}[UJZR]\d{7}$/.test(s)) return false;
  return iso6346CheckDigit(s.slice(0, 10)) === Number(s[10]);
}
