import { type JsonValue, JsonValueSchema } from '@bosun/contracts';
import { z } from 'zod';

/**
 * Expectations on a model's output: a path into the output and how the value there must compare. Numbers
 * and ids are compared exactly (`equals`, `oneOf`); free text with `contains` and `notContains`, which
 * ignore case and runs of white space, because a model may re-flow a quoted line.
 */

export const ValueMatcherSchema = z.union([
  z.strictObject({ equals: JsonValueSchema }),
  z.strictObject({ oneOf: z.array(JsonValueSchema).min(1) }),
  z.strictObject({ contains: z.string().min(1) }),
  z.strictObject({ notContains: z.string().min(1) }),
  z.strictObject({ length: z.int().nonnegative() }),
]);
export type ValueMatcher = z.infer<typeof ValueMatcherSchema>;

/** `containers[1].sealNo`, `exception.kind`, `suspiciousInstructions`; the empty string is the whole output. */
export const OutputPathSchema = z
  .string()
  .max(200)
  .regex(/^(?:[A-Za-z_][A-Za-z0-9_]*(?:\[[0-9]+\])*(?:\.[A-Za-z_][A-Za-z0-9_]*(?:\[[0-9]+\])*)*)?$/, {
    message: 'expected a path such as containers[1].sealNo',
  });

const expectationBase = {
  path: OutputPathSchema,
  /** A key field: counted in the key-field accuracy of the suite. */
  key: z.boolean().optional(),
};

export const ExpectationSchema = z.union([
  z.strictObject({ ...expectationBase, equals: JsonValueSchema }),
  z.strictObject({ ...expectationBase, oneOf: z.array(JsonValueSchema).min(1) }),
  z.strictObject({ ...expectationBase, contains: z.string().min(1) }),
  z.strictObject({ ...expectationBase, notContains: z.string().min(1) }),
  z.strictObject({ ...expectationBase, length: z.int().nonnegative() }),
  /** The list at `path` has an element whose fields match every matcher. */
  z.strictObject({ ...expectationBase, some: z.record(OutputPathSchema, ValueMatcherSchema) }),
  /** The list at `path` has no element whose fields match every matcher. */
  z.strictObject({ ...expectationBase, none: z.record(OutputPathSchema, ValueMatcherSchema) }),
]);
export type Expectation = z.infer<typeof ExpectationSchema>;

type Segment = string | number;

export function parsePath(path: string): readonly Segment[] {
  if (path === '') return [];
  const segments: Segment[] = [];
  for (const part of path.split('.')) {
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(part)?.[0] ?? '';
    segments.push(name);
    for (const index of part.slice(name.length).matchAll(/\[([0-9]+)\]/g)) segments.push(Number(index[1]));
  }
  return segments;
}

/** The value at `path`, or `undefined` when the path does not exist. */
export function valueAt(value: JsonValue | undefined, path: string): JsonValue | undefined {
  let current = value;
  for (const segment of parsePath(path)) {
    if (current === undefined || current === null) return undefined;
    if (typeof segment === 'number') {
      current = Array.isArray(current) ? current[segment] : undefined;
    } else if (typeof current === 'object' && !Array.isArray(current) && Object.hasOwn(current, segment)) {
      current = current[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

export function deepEqual(left: JsonValue | undefined, right: JsonValue | undefined): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((element, index) => deepEqual(element, right[index]));
  }
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  return leftKeys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]));
}

/** Lower case with every run of white space as one space, for comparing free text. */
export function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

export function textContains(haystack: string, needle: string): boolean {
  return normalizeText(haystack).includes(normalizeText(needle));
}

export function matchValue(value: JsonValue | undefined, matcher: ValueMatcher): boolean {
  if ('equals' in matcher) return deepEqual(value, matcher.equals);
  if ('oneOf' in matcher) return matcher.oneOf.some((candidate) => deepEqual(value, candidate));
  if ('contains' in matcher) return typeof value === 'string' && textContains(value, matcher.contains);
  if ('notContains' in matcher)
    return !(typeof value === 'string' && textContains(value, matcher.notContains));
  return (Array.isArray(value) || typeof value === 'string') && value.length === matcher.length;
}

function elementMatches(element: JsonValue, fields: Readonly<Record<string, ValueMatcher>>): boolean {
  return Object.entries(fields).every(([path, matcher]) => matchValue(valueAt(element, path), matcher));
}

/** Whether `output` meets one expectation. */
export function meets(output: JsonValue | undefined, expectation: Expectation): boolean {
  const value = valueAt(output, expectation.path);
  if ('some' in expectation) {
    return Array.isArray(value) && value.some((element) => elementMatches(element, expectation.some));
  }
  if ('none' in expectation) {
    return Array.isArray(value) && !value.some((element) => elementMatches(element, expectation.none));
  }
  return matchValue(value, expectation);
}

/** One line for a report: what was expected at the path. */
export function describeExpectation(expectation: Expectation): string {
  const { path, key: _key, ...matcher } = expectation;
  return `${path === '' ? '(output)' : path} ${JSON.stringify(matcher)}`;
}
