/**
 * Safe expression language for workflow configuration.
 *
 *   "{{ trigger.subject }}"                       → raw value (type preserved) when the whole string is one expression
 *   "Shipment {{ nodes.extract.shipmentRef }}"    → string interpolation
 *   "{{ sum(nodes.extract.lines, 'grossWeightKg') }}"
 *
 * Grammar: literal | path | fn(args…). Roots: trigger, nodes, vars, run, item. No eval, no prototype access,
 * no I/O: expressions are evaluated identically by the editor preview, the validator and the engine,
 * and a tenant cannot run arbitrary code inside the shared runtime.
 */

export type Ast =
  | { t: 'lit'; v: unknown }
  | { t: 'path'; root: string; segs: Array<string | number> }
  | { t: 'call'; fn: string; args: Ast[] };

export const ALLOWED_ROOTS = ['trigger', 'nodes', 'vars', 'run', 'item'] as const;

export class ExpressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpressionError';
  }
}

class Parser {
  private i = 0;
  constructor(private readonly s: string) {}

  parse(): Ast {
    const a = this.expr();
    this.ws();
    if (this.i < this.s.length) throw new ExpressionError(`Unexpected "${this.s[this.i]}" at ${this.i} in "${this.s}"`);
    return a;
  }

  private ws() {
    while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++;
  }

  private expr(): Ast {
    this.ws();
    const c = this.s[this.i];
    if (c === undefined) throw new ExpressionError(`Unexpected end of expression "${this.s}"`);
    if (c === '"' || c === "'") return { t: 'lit', v: this.str() };
    if (/[0-9]/.test(c) || (c === '-' && /[0-9]/.test(this.s[this.i + 1] ?? ''))) return { t: 'lit', v: this.num() };
    const id = this.ident();
    if (id === 'true') return { t: 'lit', v: true };
    if (id === 'false') return { t: 'lit', v: false };
    if (id === 'null') return { t: 'lit', v: null };
    this.ws();
    if (this.s[this.i] === '(') {
      this.i++;
      const args: Ast[] = [];
      this.ws();
      if (this.s[this.i] === ')') {
        this.i++;
        return { t: 'call', fn: id, args };
      }
      for (;;) {
        args.push(this.expr());
        this.ws();
        if (this.s[this.i] === ',') {
          this.i++;
          continue;
        }
        if (this.s[this.i] === ')') {
          this.i++;
          break;
        }
        throw new ExpressionError(`Expected "," or ")" in "${this.s}"`);
      }
      return { t: 'call', fn: id, args };
    }
    const segs: Array<string | number> = [];
    for (;;) {
      if (this.s[this.i] === '.') {
        this.i++;
        segs.push(this.ident());
      } else if (this.s[this.i] === '[') {
        this.i++;
        this.ws();
        const q = this.s[this.i];
        const seg = q === '"' || q === "'" ? this.str() : this.num();
        this.ws();
        if (this.s[this.i] !== ']') throw new ExpressionError(`Expected "]" in "${this.s}"`);
        this.i++;
        segs.push(seg);
      } else break;
    }
    return { t: 'path', root: id, segs };
  }

  private ident(): string {
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.s.slice(this.i));
    if (!m) throw new ExpressionError(`Expected identifier at ${this.i} in "${this.s}"`);
    this.i += m[0].length;
    return m[0];
  }

  private str(): string {
    const q = this.s[this.i++];
    let out = '';
    while (this.i < this.s.length && this.s[this.i] !== q) {
      if (this.s[this.i] === '\\') this.i++;
      out += this.s[this.i++];
    }
    if (this.s[this.i] !== q) throw new ExpressionError(`Unterminated string in "${this.s}"`);
    this.i++;
    return out;
  }

  private num(): number {
    const m = /^-?\d+(\.\d+)?/.exec(this.s.slice(this.i));
    if (!m) throw new ExpressionError(`Expected number in "${this.s}"`);
    this.i += m[0].length;
    return Number(m[0]);
  }
}

const parseCache = new Map<string, Ast>();
export function parseExpression(src: string): Ast {
  const cached = parseCache.get(src);
  if (cached) return cached;
  const ast = new Parser(src).parse();
  if (parseCache.size > 5000) parseCache.clear();
  parseCache.set(src, ast);
  return ast;
}

export interface Scope {
  trigger?: unknown;
  nodes?: Record<string, unknown>;
  vars?: Record<string, unknown>;
  run?: Record<string, unknown>;
  item?: unknown;
  now?: string;
}

const num = (x: unknown) => {
  const n = Number(x);
  return Number.isFinite(n) ? n : 0;
};
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const field = (it: unknown, f?: unknown) => (f === undefined ? it : (it as Record<string, unknown> | null)?.[String(f)]);

export const FUNCTIONS: Record<string, (...a: unknown[]) => unknown> = {
  length: (x) => (Array.isArray(x) || typeof x === 'string' ? x.length : x && typeof x === 'object' ? Object.keys(x).length : 0),
  count: (x) => arr(x).length,
  sum: (a, f) => arr(a).reduce<number>((acc, it) => acc + num(field(it, f)), 0),
  min: (...a) => Math.min(...a.flatMap((x) => (Array.isArray(x) ? x : [x])).map(num)),
  max: (...a) => Math.max(...a.flatMap((x) => (Array.isArray(x) ? x : [x])).map(num)),
  pluck: (a, f) => arr(a).map((it) => field(it, f)),
  first: (a) => arr(a)[0],
  last: (a) => arr(a)[arr(a).length - 1],
  round: (x, d) => {
    const p = 10 ** num(d ?? 0);
    return Math.round(num(x) * p) / p;
  },
  abs: (x) => Math.abs(num(x)),
  number: (x) => num(x),
  string: (x) => (x === undefined || x === null ? '' : typeof x === 'object' ? JSON.stringify(x) : String(x)),
  lower: (x) => String(x ?? '').toLowerCase(),
  upper: (x) => String(x ?? '').toUpperCase(),
  trim: (x) => String(x ?? '').trim(),
  concat: (...a) => a.map((x) => (x === undefined || x === null ? '' : String(x))).join(''),
  join: (a, sep) => arr(a).map((x) => String(x ?? '')).join(sep === undefined ? ', ' : String(sep)),
  json: (x) => JSON.stringify(x ?? null),
  coalesce: (...a) => a.find((x) => x !== undefined && x !== null && x !== ''),
  contains: (hay, needle) =>
    Array.isArray(hay) ? hay.includes(needle) : String(hay ?? '').toLowerCase().includes(String(needle ?? '').toLowerCase()),
  percentDiff: (a, b) => {
    const x = num(a);
    const y = num(b);
    return y === 0 ? (x === 0 ? 0 : 100) : (Math.abs(x - y) / Math.abs(y)) * 100;
  },
  not: (x) => !x,
  eq: (a, b) => a === b,
  and: (...a) => a.every(Boolean),
  or: (...a) => a.some(Boolean),
  if: (c, a, b) => (c ? a : b),
};

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

export function evaluateAst(ast: Ast, scope: Scope): unknown {
  switch (ast.t) {
    case 'lit':
      return ast.v;
    case 'call': {
      if (ast.fn === 'now') return scope.now ?? new Date().toISOString();
      const fn = Object.hasOwn(FUNCTIONS, ast.fn) ? FUNCTIONS[ast.fn] : undefined;
      if (!fn) throw new ExpressionError(`Unknown function "${ast.fn}"`);
      return fn(...ast.args.map((a) => evaluateAst(a, scope)));
    }
    case 'path': {
      if (!(ALLOWED_ROOTS as readonly string[]).includes(ast.root)) throw new ExpressionError(`Unknown root "${ast.root}"`);
      let cur: unknown = (scope as Record<string, unknown>)[ast.root];
      for (const seg of ast.segs) {
        if (cur === null || cur === undefined) return undefined;
        if (typeof seg === 'string' && FORBIDDEN_SEGMENTS.has(seg)) throw new ExpressionError(`Forbidden property "${seg}"`);
        if (typeof cur !== 'object') return undefined;
        if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
        cur = (cur as Record<string | number, unknown>)[seg];
      }
      return cur;
    }
  }
}

export const evaluateExpression = (src: string, scope: Scope): unknown => evaluateAst(parseExpression(src), scope);

const TEMPLATE_RE = /\{\{\s*([^}]+?)\s*\}\}/g;

function isWholeTemplate(s: string): string | null {
  const t = s.trim();
  if (!t.startsWith('{{') || !t.endsWith('}}')) return null;
  if ((t.match(/\{\{/g) ?? []).length !== 1) return null;
  return t.slice(2, -2).trim();
}

/** Resolve every template inside a config value (objects and arrays recursively). */
export function resolveTemplates(value: unknown, scope: Scope): unknown {
  if (typeof value === 'string') {
    const whole = isWholeTemplate(value);
    if (whole !== null) return evaluateExpression(whole, scope);
    if (!value.includes('{{')) return value;
    return value.replace(TEMPLATE_RE, (_, expr: string) => {
      const v = evaluateExpression(expr, scope);
      if (v === undefined || v === null) return '';
      return typeof v === 'object' ? JSON.stringify(v) : String(v);
    });
  }
  if (Array.isArray(value)) return value.map((v) => resolveTemplates(v, scope));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = resolveTemplates(v, scope);
    return out;
  }
  return value;
}

/** All expression sources inside a config value. */
export function collectExpressions(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    for (const m of value.matchAll(TEMPLATE_RE)) out.push(m[1].trim());
  } else if (Array.isArray(value)) value.forEach((v) => collectExpressions(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => collectExpressions(v, out));
  return out;
}

function walkAst(ast: Ast, visit: (a: Ast) => void) {
  visit(ast);
  if (ast.t === 'call') ast.args.forEach((a) => walkAst(a, visit));
}

/** Static analysis: parse errors and node references, used by the validator and the editor. */
export function analyseExpressions(value: unknown): { errors: string[]; nodeRefs: string[] } {
  const errors: string[] = [];
  const nodeRefs = new Set<string>();
  for (const src of collectExpressions(value)) {
    try {
      walkAst(parseExpression(src), (a) => {
        if (a.t === 'path') {
          if (!(ALLOWED_ROOTS as readonly string[]).includes(a.root)) errors.push(`Unknown root "${a.root}" in "${src}"`);
          if (a.root === 'nodes' && typeof a.segs[0] === 'string') nodeRefs.add(a.segs[0]);
        }
        if (a.t === 'call' && a.fn !== 'now' && !Object.hasOwn(FUNCTIONS, a.fn)) errors.push(`Unknown function "${a.fn}" in "${src}"`);
      });
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  return { errors, nodeRefs: [...nodeRefs] };
}

export type ComparisonOperator = '==' | '!=' | '>' | '>=' | '<' | '<=' | 'contains' | 'exists' | 'not_exists' | 'truthy';

export function compare(left: unknown, op: ComparisonOperator, right?: unknown): boolean {
  switch (op) {
    case '==':
      return left === right || (left !== null && right !== null && left !== undefined && String(left) === String(right));
    case '!=':
      return !compare(left, '==', right);
    case '>':
      return Number(left) > Number(right);
    case '>=':
      return Number(left) >= Number(right);
    case '<':
      return Number(left) < Number(right);
    case '<=':
      return Number(left) <= Number(right);
    case 'contains':
      return FUNCTIONS.contains(left, right) as boolean;
    case 'exists':
      return left !== undefined && left !== null && left !== '';
    case 'not_exists':
      return left === undefined || left === null || left === '';
    case 'truthy':
      return Boolean(left) && !(Array.isArray(left) && left.length === 0);
  }
}
