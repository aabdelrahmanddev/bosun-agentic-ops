import { isValidContainerNumber } from '../freight/iso6346';
import type { ValidationRuleConfig } from './catalog';

export interface RuleIssue {
  ruleId: string;
  severity: 'error' | 'warning';
  message: string;
  actual?: unknown;
  expected?: unknown;
}

const empty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

/** Evaluate already-resolved validation rules. Pure and deterministic: no model involved. */
export function runValidationRules(rules: ValidationRuleConfig[]): { valid: boolean; issues: RuleIssue[]; checked: number } {
  const issues: RuleIssue[] = [];
  for (const r of rules) {
    const severity = r.severity ?? 'error';
    switch (r.kind) {
      case 'required':
        if (empty(r.value)) issues.push({ ruleId: r.id, severity, message: r.message });
        break;
      case 'equals':
        if (String(r.actual) !== String(r.expected)) issues.push({ ruleId: r.id, severity, message: r.message, actual: r.actual, expected: r.expected });
        break;
      case 'tolerance': {
        const a = Number(r.actual);
        const e = Number(r.expected);
        if (!Number.isFinite(a) || !Number.isFinite(e)) {
          issues.push({ ruleId: r.id, severity, message: `${r.message} (value missing)`, actual: r.actual, expected: r.expected });
          break;
        }
        const abs = Math.abs(a - e);
        const pct = e === 0 ? (a === 0 ? 0 : 100) : (abs / Math.abs(e)) * 100;
        const okPct = r.maxPercent === undefined || pct <= r.maxPercent;
        const okAbs = r.maxAbsolute === undefined || abs <= r.maxAbsolute;
        if (!okPct || !okAbs) {
          issues.push({
            ruleId: r.id,
            severity,
            message: `${r.message} (difference ${abs.toFixed(1)}, ${pct.toFixed(2)}%)`,
            actual: a,
            expected: e,
          });
        }
        break;
      }
      case 'regex': {
        // Patterns are tenant-authored and run on the shared worker: bound them to keep catastrophic backtracking
        // (ReDoS) out. Heuristic, not a proof: length caps plus a ban on nested quantifiers and backreferences.
        const unsafe = unsafeRegexReason(r.pattern);
        let re: RegExp;
        try {
          if (unsafe) throw new Error(unsafe);
          re = new RegExp(r.pattern);
        } catch (e) {
          issues.push({ ruleId: r.id, severity: 'error', message: `invalid pattern: ${(e as Error).message}` });
          break;
        }
        const values = (Array.isArray(r.value) ? r.value : [r.value]).slice(0, MAX_REGEX_VALUES);
        const bad = values.filter((v) => {
          const s = String(v ?? '');
          return s.length > MAX_REGEX_INPUT || !re.test(s);
        });
        if (bad.length) issues.push({ ruleId: r.id, severity, message: r.message, actual: bad });
        break;
      }
      case 'container_numbers': {
        const values = (Array.isArray(r.value) ? r.value : [r.value]).map((v) => String(v ?? ''));
        const bad = values.filter((v) => !isValidContainerNumber(v));
        if (bad.length) issues.push({ ruleId: r.id, severity, message: r.message, actual: bad });
        break;
      }
      case 'expression':
        if (!r.value) issues.push({ ruleId: r.id, severity, message: r.message });
        break;
    }
  }
  return { valid: !issues.some((i) => i.severity === 'error'), issues, checked: rules.length };
}

const MAX_REGEX_PATTERN = 200;
const MAX_REGEX_INPUT = 1_000;
const MAX_REGEX_VALUES = 500;

/** Returns why a tenant-supplied pattern is refused, or undefined when it is accepted. */
export function unsafeRegexReason(pattern: string): string | undefined {
  if (pattern.length > MAX_REGEX_PATTERN) return `pattern longer than ${MAX_REGEX_PATTERN} characters`;
  if (/\\[1-9]|\\k</.test(pattern)) return 'backreferences are not allowed';
  // A quantified group that itself contains a quantifier: (a+)+, (\w*)*, (a|b+){2,}
  if (/\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*[+*{]/.test(pattern)) return 'nested quantifiers are not allowed';
  return undefined;
}
