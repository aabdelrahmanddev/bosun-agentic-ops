import { CurrencyCodeSchema, type JsonObject, type JsonValue, PlatformError } from '@bosun/contracts';
import { formatMoney } from './money.ts';

/**
 * The expression language of the Workflow Spec: `{{ ... }}` inside the string values of a step input.
 *
 * It is a path language, not a programming language. An expression is a path into the run state
 * (`trigger.reference`, `steps.extract.containers[0].containerNo`, `item.containerNo`, `result.chargeId`),
 * a literal, or a call of one of a fixed set of pure functions. Nothing is ever evaluated as code, and a
 * path can only reach own properties of JSON values, never a prototype.
 *
 * A string that is exactly one expression yields the value with its type (a number stays a number, which
 * matters for amounts). Any other string is a template: each expression must yield a string, a number or a
 * boolean, and is written into the text.
 */

export const EXPRESSION_ROOTS = ['trigger', 'steps', 'item', 'result'] as const;
export type ExpressionRoot = (typeof EXPRESSION_ROOTS)[number];

export type ExpressionErrorKind =
  /** The text is not an expression. */
  | 'syntax'
  /** A path starts with something other than `trigger`, `steps`, `item` or `result`. */
  | 'unknown_root'
  | 'unknown_function'
  /** A function was called with the wrong number of arguments. */
  | 'arity'
  /** The path does not exist in the run state. */
  | 'unknown_path'
  /** A value has the wrong type for where it is used. */
  | 'type';

/** A failure to parse or evaluate an expression, with where in the source string it happened. */
export class ExpressionError extends PlatformError {
  readonly kind: ExpressionErrorKind;
  /** The whole string the expression was written in. */
  readonly source: string;
  /** Offset into `source`, in UTF-16 code units, of the token the error is about. */
  readonly offset: number;

  constructor(kind: ExpressionErrorKind, message: string, source: string, offset: number) {
    super('validation', `${message} (at character ${offset + 1} of "${source}")`, {
      details: { kind, source, offset },
    });
    this.name = 'ExpressionError';
    this.kind = kind;
    this.source = source;
    this.offset = offset;
  }
}

export type PathSegment =
  { readonly key: string; readonly offset: number } | { readonly index: number; readonly offset: number };

export type ExpressionNode =
  | {
      readonly type: 'path';
      readonly root: ExpressionRoot;
      readonly segments: readonly PathSegment[];
      readonly offset: number;
    }
  | {
      readonly type: 'call';
      readonly name: string;
      readonly args: readonly ExpressionNode[];
      readonly offset: number;
    }
  | { readonly type: 'literal'; readonly value: string | number | boolean | null; readonly offset: number };

export type TemplatePart =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'expression'; readonly node: ExpressionNode };

/** What an expression is evaluated against. The executor builds it from the tenant's step store. */
export interface ExpressionScope {
  /** The trigger payload. */
  readonly trigger: JsonValue;
  /** Output of every step that has completed, by step id. */
  readonly steps: Readonly<Record<string, JsonValue>>;
  /** The current element, inside a `foreach`. */
  readonly item?: JsonValue;
  /** The result of the write being undone, inside a compensation. */
  readonly result?: JsonValue;
}

// --- Functions --------------------------------------------------------------------------------------

interface FunctionDefinition {
  readonly minArgs: number;
  readonly maxArgs: number;
  /** `fail` reports a type error at the argument with the given position. */
  readonly apply: (
    args: readonly JsonValue[],
    fail: (argument: number, message: string) => never,
  ) => JsonValue;
}

function isScalar(value: JsonValue): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const FUNCTIONS: Readonly<Record<string, FunctionDefinition>> = {
  /** `length(list)` or `length(text)`. */
  length: {
    minArgs: 1,
    maxArgs: 1,
    apply: ([value], fail) => {
      if (Array.isArray(value) || typeof value === 'string') return value.length;
      return fail(0, 'length() needs a list or a string');
    },
  },
  /** `concat(a, b, ...)`: the arguments written one after the other. */
  concat: {
    minArgs: 1,
    maxArgs: 16,
    apply: (args, fail) =>
      args
        .map((value, position) =>
          isScalar(value) ? String(value) : fail(position, 'concat() needs strings, numbers or booleans'),
        )
        .join(''),
  },
  /** `sum(list)` of whole numbers, or `sum(list, "field")` of that field of each element. */
  sum: {
    minArgs: 1,
    maxArgs: 2,
    apply: ([list, field], fail) => {
      if (!Array.isArray(list)) return fail(0, 'sum() needs a list');
      if (field !== undefined && typeof field !== 'string') return fail(1, 'sum() needs a field name');
      let total = 0;
      for (const element of list) {
        const value = field === undefined ? element : isJsonObject(element) ? element[field] : undefined;
        if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
          return fail(0, 'sum() adds whole numbers only');
        }
        total += value;
        if (!Number.isSafeInteger(total)) return fail(0, 'sum() overflowed');
      }
      return total;
    },
  },
  /** `formatMinor(18000, "EUR")` gives `180.00 EUR`, for texts a person reads. */
  formatMinor: {
    minArgs: 2,
    maxArgs: 2,
    apply: ([amountMinor, currency], fail) => {
      if (typeof amountMinor !== 'number' || !Number.isSafeInteger(amountMinor)) {
        return fail(0, 'formatMinor() needs a whole number of minor units');
      }
      const parsed = CurrencyCodeSchema.safeParse(currency);
      if (!parsed.success) return fail(1, 'formatMinor() needs an ISO 4217 currency code');
      return formatMoney({ amountMinor, currency: parsed.data });
    },
  },
};

/** `default(path, fallback)` is evaluated by the evaluator itself, because a missing path must not throw. */
const DEFAULT_FUNCTION = 'default';

/** Every function name an expression may call. */
export const EXPRESSION_FUNCTIONS: readonly string[] = [...Object.keys(FUNCTIONS), DEFAULT_FUNCTION].sort();

/**
 * Functions whose result carries no text from their arguments: a count, a sum, an amount formatted from a
 * whole number and a validated currency code. The compiler's Rule of Two check treats their result as trusted
 * whatever they read. A function added to `FUNCTIONS` is not listed here unless the same holds for it.
 */
export const TEXT_FREE_FUNCTIONS: ReadonlySet<string> = new Set(['length', 'sum', 'formatMinor']);

// --- Parser -----------------------------------------------------------------------------------------

const OPEN = '{{';
const CLOSE = '}}';
const IDENTIFIER_START = /[A-Za-z_]/;
const IDENTIFIER_PART = /[A-Za-z0-9_]/;
/** A step id is a slug, so a path segment may contain "-" after its first character. */
const SEGMENT_START = /[A-Za-z0-9_]/;
const SEGMENT_PART = /[A-Za-z0-9_-]/;
const DIGIT = /[0-9]/;
const SPACE = /\s/;

class Parser {
  private position: number;

  constructor(
    private readonly source: string,
    start: number,
    private readonly end: number,
  ) {
    this.position = start;
  }

  parse(): ExpressionNode {
    const node = this.expression();
    this.skipSpace();
    if (this.position < this.end) throw this.error('syntax', `Unexpected "${this.peek()}"`);
    return node;
  }

  private error(kind: ExpressionErrorKind, message: string, offset = this.position): ExpressionError {
    return new ExpressionError(kind, message, this.source, offset);
  }

  private peek(): string {
    return this.position < this.end ? this.source.charAt(this.position) : '';
  }

  private skipSpace(): void {
    while (this.position < this.end && SPACE.test(this.peek())) this.position += 1;
  }

  private take(pattern: RegExp): string {
    const start = this.position;
    while (this.position < this.end && pattern.test(this.peek())) this.position += 1;
    return this.source.slice(start, this.position);
  }

  private expression(): ExpressionNode {
    this.skipSpace();
    const offset = this.position;
    const next = this.peek();
    if (next === '') throw this.error('syntax', 'An expression is empty');
    if (next === '"' || next === "'") return { type: 'literal', value: this.string(next), offset };
    if (DIGIT.test(next) || next === '-') return { type: 'literal', value: this.integer(), offset };
    if (!IDENTIFIER_START.test(next)) throw this.error('syntax', `Unexpected "${next}"`);

    const name = this.take(IDENTIFIER_PART);
    this.skipSpace();
    if (this.peek() === '(') return this.call(name, offset);
    if (name === 'true' || name === 'false') return { type: 'literal', value: name === 'true', offset };
    if (name === 'null') return { type: 'literal', value: null, offset };
    return this.path(name, offset);
  }

  private string(quote: string): string {
    const start = this.position;
    this.position += 1;
    const close = this.source.indexOf(quote, this.position);
    if (close === -1 || close >= this.end) throw this.error('syntax', 'A string is not closed', start);
    const value = this.source.slice(this.position, close);
    this.position = close + 1;
    return value;
  }

  private integer(): number {
    const start = this.position;
    if (this.peek() === '-') this.position += 1;
    const digits = this.take(DIGIT);
    const value = Number(this.source.slice(start, this.position));
    if (digits === '' || !Number.isSafeInteger(value)) {
      throw this.error('syntax', 'Expected a whole number', start);
    }
    return value;
  }

  private call(name: string, offset: number): ExpressionNode {
    // `Object.hasOwn` keeps a name such as "constructor" from resolving to something inherited.
    const definition =
      name === DEFAULT_FUNCTION
        ? { minArgs: 2, maxArgs: 2 }
        : Object.hasOwn(FUNCTIONS, name)
          ? FUNCTIONS[name]
          : undefined;
    if (definition === undefined) {
      throw this.error(
        'unknown_function',
        `Unknown function "${name}". Available: ${EXPRESSION_FUNCTIONS.join(', ')}`,
        offset,
      );
    }
    this.position += 1;
    const args: ExpressionNode[] = [];
    this.skipSpace();
    if (this.peek() === ')') {
      this.position += 1;
    } else {
      for (;;) {
        args.push(this.expression());
        this.skipSpace();
        const separator = this.peek();
        this.position += 1;
        if (separator === ')') break;
        if (separator !== ',') {
          throw this.error('syntax', 'Expected "," or ")" in the argument list', this.position - 1);
        }
      }
    }
    if (args.length < definition.minArgs || args.length > definition.maxArgs) {
      const expected =
        definition.minArgs === definition.maxArgs
          ? String(definition.minArgs)
          : `${definition.minArgs} to ${definition.maxArgs}`;
      throw this.error('arity', `${name}() takes ${expected} argument(s), not ${args.length}`, offset);
    }
    return { type: 'call', name, args, offset };
  }

  private path(rootName: string, offset: number): ExpressionNode {
    const root = EXPRESSION_ROOTS.find((candidate) => candidate === rootName);
    if (root === undefined) {
      throw this.error(
        'unknown_root',
        `Unknown name "${rootName}". A path starts with ${EXPRESSION_ROOTS.join(', ')}`,
        offset,
      );
    }
    const segments: PathSegment[] = [];
    for (;;) {
      const next = this.peek();
      if (next === '.') {
        this.position += 1;
        const segmentOffset = this.position;
        if (!SEGMENT_START.test(this.peek())) throw this.error('syntax', 'Expected a name after "."');
        segments.push({ key: this.take(SEGMENT_PART), offset: segmentOffset });
      } else if (next === '[') {
        this.position += 1;
        const segmentOffset = this.position;
        const digits = this.take(DIGIT);
        if (digits === '' || this.peek() !== ']') {
          throw this.error('syntax', 'Expected a list position such as [0]', segmentOffset);
        }
        this.position += 1;
        segments.push({ index: Number(digits), offset: segmentOffset });
      } else {
        return { type: 'path', root, segments, offset };
      }
    }
  }
}

/** Splits a string into literal text and parsed expressions. Throws `ExpressionError` on the first fault. */
export function parseTemplate(source: string): readonly TemplatePart[] {
  const parts: TemplatePart[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    const open = source.indexOf(OPEN, cursor);
    if (open === -1) break;
    const close = source.indexOf(CLOSE, open + OPEN.length);
    if (close === -1)
      throw new ExpressionError('syntax', 'An expression is not closed with "}}"', source, open);
    if (open > cursor) parts.push({ type: 'text', value: source.slice(cursor, open) });
    parts.push({ type: 'expression', node: new Parser(source, open + OPEN.length, close).parse() });
    cursor = close + CLOSE.length;
  }
  if (cursor < source.length) parts.push({ type: 'text', value: source.slice(cursor) });
  return parts;
}

/** True when the string contains at least one `{{`. */
export function hasExpression(source: string): boolean {
  return source.includes(OPEN);
}

// --- Static analysis --------------------------------------------------------------------------------

/** A path an expression reads, for the validator: `steps.extract.shipmentRef` is root `steps`, two segments. */
export interface PathReference {
  readonly root: ExpressionRoot;
  readonly segments: readonly (string | number)[];
  readonly source: string;
  readonly offset: number;
  /** True when the path is the first argument of `default()`, so it may be absent at run time. */
  readonly optional: boolean;
}

function collect(node: ExpressionNode, source: string, optional: boolean, into: PathReference[]): void {
  if (node.type === 'path') {
    into.push({
      root: node.root,
      segments: node.segments.map((segment) => ('key' in segment ? segment.key : segment.index)),
      source,
      offset: node.offset,
      optional,
    });
  } else if (node.type === 'call') {
    node.args.forEach((argument, position) => {
      collect(argument, source, optional || (node.name === DEFAULT_FUNCTION && position === 0), into);
    });
  }
}

/** Every path the expressions of a string read. Throws `ExpressionError` if the string does not parse. */
export function referencesOf(source: string): readonly PathReference[] {
  const references: PathReference[] = [];
  for (const part of parseTemplate(source)) {
    if (part.type === 'expression') collect(part.node, source, false, references);
  }
  return references;
}

/** A string found somewhere inside a JSON value, with the path to it. */
export interface LocatedString {
  readonly path: readonly (string | number)[];
  readonly text: string;
}

/** Every string inside a JSON value, depth first, keys in the order written. */
export function stringsIn(
  value: JsonValue,
  path: readonly (string | number)[] = [],
): readonly LocatedString[] {
  if (typeof value === 'string') return [{ path, text: value }];
  if (Array.isArray(value)) return value.flatMap((element, index) => stringsIn(element, [...path, index]));
  if (isJsonObject(value)) {
    return Object.keys(value).flatMap((key) => {
      const member = value[key];
      return member === undefined ? [] : stringsIn(member, [...path, key]);
    });
  }
  return [];
}

// --- Evaluation -------------------------------------------------------------------------------------

/** Marks "this path is absent" inside the evaluator, so that `default()` can tell absence from failure. */
const ABSENT = Symbol('absent');

interface Missing {
  readonly marker: typeof ABSENT;
  readonly message: string;
  readonly offset: number;
}

function missing(message: string, offset: number): Missing {
  return { marker: ABSENT, message, offset };
}

function isMissing(value: JsonValue | Missing): value is Missing {
  return typeof value === 'object' && value !== null && 'marker' in value && value.marker === ABSENT;
}

function rootValue(node: ExpressionNode & { type: 'path' }, scope: ExpressionScope): JsonValue | Missing {
  switch (node.root) {
    case 'trigger':
      return scope.trigger;
    case 'steps':
      return scope.steps;
    case 'item':
      return scope.item === undefined
        ? missing('"item" exists only inside a foreach step', node.offset)
        : scope.item;
    case 'result':
      return scope.result === undefined
        ? missing('"result" exists only inside a compensation', node.offset)
        : scope.result;
  }
}

function walk(node: ExpressionNode & { type: 'path' }, scope: ExpressionScope): JsonValue | Missing {
  let current = rootValue(node, scope);
  let walked: string = node.root;
  for (const segment of node.segments) {
    if (isMissing(current)) return current;
    if ('key' in segment) {
      // `Object.hasOwn` keeps a path from reaching `__proto__` or `constructor`.
      const member =
        isJsonObject(current) && Object.hasOwn(current, segment.key) ? current[segment.key] : undefined;
      if (member === undefined) return missing(`"${walked}" has no "${segment.key}"`, segment.offset);
      current = member;
      walked = `${walked}.${segment.key}`;
    } else {
      const element = Array.isArray(current) ? current[segment.index] : undefined;
      if (element === undefined)
        return missing(`"${walked}" has no element [${segment.index}]`, segment.offset);
      current = element;
      walked = `${walked}[${segment.index}]`;
    }
  }
  return current;
}

function evaluateNode(node: ExpressionNode, scope: ExpressionScope, source: string): JsonValue | Missing {
  if (node.type === 'literal') return node.value;
  if (node.type === 'path') return walk(node, scope);

  const [first, second] = node.args;
  if (node.name === DEFAULT_FUNCTION && first !== undefined && second !== undefined) {
    const value = evaluateNode(first, scope, source);
    return isMissing(value) || value === null ? evaluateNode(second, scope, source) : value;
  }
  const definition = FUNCTIONS[node.name];
  if (definition === undefined) {
    throw new ExpressionError('unknown_function', `Unknown function "${node.name}"`, source, node.offset);
  }
  const args: JsonValue[] = [];
  for (const argument of node.args) {
    const value = evaluateNode(argument, scope, source);
    if (isMissing(value)) return value;
    args.push(value);
  }
  return definition.apply(args, (position, message) => {
    throw new ExpressionError('type', message, source, node.args[position]?.offset ?? node.offset);
  });
}

function evaluateStrict(node: ExpressionNode, scope: ExpressionScope, source: string): JsonValue {
  const value = evaluateNode(node, scope, source);
  if (isMissing(value)) throw new ExpressionError('unknown_path', value.message, source, value.offset);
  return value;
}

/**
 * Resolves one string against the run state. A string that is a single expression yields the value itself;
 * a string with text around its expressions yields text. A string without `{{` is returned unchanged.
 */
export function resolveTemplate(source: string, scope: ExpressionScope): JsonValue {
  if (!hasExpression(source)) return source;
  const parts = parseTemplate(source);
  const [only] = parts;
  if (parts.length === 1 && only !== undefined && only.type === 'expression') {
    return evaluateStrict(only.node, scope, source);
  }
  return parts
    .map((part) => {
      if (part.type === 'text') return part.value;
      const value = evaluateStrict(part.node, scope, source);
      if (!isScalar(value)) {
        throw new ExpressionError(
          'type',
          'Only a string, a number or a boolean can be written into a text',
          source,
          part.node.offset,
        );
      }
      return String(value);
    })
    .join('');
}

function resolveValue(value: JsonValue, scope: ExpressionScope): JsonValue {
  if (typeof value === 'string') return resolveTemplate(value, scope);
  if (Array.isArray(value)) return value.map((element) => resolveValue(element, scope));
  if (isJsonObject(value)) return resolveInput(value, scope);
  return value;
}

/** Resolves every string of a step input. The result is what the step runs with. */
export function resolveInput(input: JsonObject, scope: ExpressionScope): JsonObject {
  const resolved: JsonObject = {};
  for (const key of Object.keys(input)) {
    const member = input[key];
    if (member !== undefined) resolved[key] = resolveValue(member, scope);
  }
  return resolved;
}

/** Resolves a `foreach` expression, which must yield a list. */
export function resolveForeach(expression: string, scope: ExpressionScope): readonly JsonValue[] {
  const value = resolveTemplate(expression, scope);
  if (!Array.isArray(value)) {
    throw new ExpressionError('type', 'A foreach expression must yield a list', expression, 0);
  }
  return value;
}
