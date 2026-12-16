import type { JsonObject, JsonSchema, JsonValue } from '@bosun/contracts';

/**
 * A JSON Schema validator for the subset of draft 2020-12 that agent output schemas, trigger schemas and
 * tool input schemas use. It exists because no validator library is a dependency of this package.
 *
 * It fails closed: a keyword it does not implement is reported as an error, never skipped, so a constraint
 * an author wrote cannot silently stop applying. `checkSchemaSupported` finds such keywords at compile time.
 *
 * Supported: `type`, `enum`, `const`, `properties`, `required`, `additionalProperties`, `items`, `minItems`,
 * `maxItems`, `contains`, `minLength`, `maxLength`, `pattern`, `minimum`, `maximum`, `exclusiveMinimum`,
 * `exclusiveMaximum`, `allOf`, `anyOf`, `oneOf`, `not`, `if`/`then`/`else`, and `$ref` to a pointer inside
 * the same document. Annotations (`title`, `description`, `format`, ...) are accepted and not enforced.
 */

export interface SchemaViolation {
  /** Where in the value, as a JSON pointer (`/containers/0/containerNo`). Empty for the value itself. */
  readonly path: string;
  readonly message: string;
}

export type SchemaValidation =
  { readonly valid: true } | { readonly valid: false; readonly errors: readonly SchemaViolation[] };

/** Keywords that describe and do not constrain. `format` is an annotation in draft 2020-12. */
const ANNOTATIONS = new Set([
  '$schema',
  '$id',
  '$comment',
  '$defs',
  'definitions',
  'title',
  'description',
  'default',
  'examples',
  'format',
  'deprecated',
  'readOnly',
  'writeOnly',
]);

const ASSERTIONS = new Set([
  '$ref',
  'type',
  'enum',
  'const',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'minItems',
  'maxItems',
  'contains',
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'allOf',
  'anyOf',
  'oneOf',
  'not',
  'if',
  'then',
  'else',
]);

const TYPES = new Set(['null', 'boolean', 'object', 'array', 'number', 'integer', 'string']);

/** Stops a schema that refers to itself without consuming input (`{"$ref": "#"}`) from recursing for ever. */
const MAX_DEPTH = 64;

function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function typeOf(value: JsonValue): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesType(value: JsonValue, type: string): boolean {
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  return typeOf(value) === type;
}

/** Structural equality of two JSON values, for `enum` and `const`. */
function deepEqual(left: JsonValue, right: JsonValue): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((element, index) => deepEqual(element, right[index] ?? null))
    );
  }
  if (isObject(left) && isObject(right)) {
    const keys = Object.keys(left);
    return (
      keys.length === Object.keys(right).length &&
      keys.every((key) => {
        const a = left[key];
        const b = right[key];
        return a !== undefined && b !== undefined && Object.hasOwn(right, key) && deepEqual(a, b);
      })
    );
  }
  return false;
}

/** Resolves `#`, `#/$defs/name` and deeper pointers against the root schema. */
function resolvePointer(root: JsonSchema, ref: string): JsonValue | undefined {
  if (!ref.startsWith('#')) return undefined;
  let current: JsonValue | undefined = root;
  for (const raw of ref.slice(1).split('/').slice(1)) {
    const token = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(current)) {
      current = current[Number(token)];
    } else if (isObject(current) && Object.hasOwn(current, token)) {
      current = current[token];
    } else {
      return undefined;
    }
  }
  return current;
}

class Validation {
  readonly errors: SchemaViolation[] = [];

  constructor(private readonly root: JsonSchema) {}

  /** Checks a value against a schema and records every violation under `path`. Returns whether it passed. */
  check(schema: JsonValue | undefined, value: JsonValue, path: string, depth: number): boolean {
    const before = this.errors.length;
    this.apply(schema, value, path, depth);
    return this.errors.length === before;
  }

  /** Whether a value passes, without recording anything: for `anyOf`, `oneOf`, `not`, `if` and `contains`. */
  private passes(schema: JsonValue | undefined, value: JsonValue, path: string, depth: number): boolean {
    const probe = new Validation(this.root);
    return probe.check(schema, value, path, depth);
  }

  private fail(path: string, message: string): void {
    this.errors.push({ path, message });
  }

  private apply(schema: JsonValue | undefined, value: JsonValue, path: string, depth: number): void {
    if (schema === true) return;
    if (schema === false) {
      this.fail(path, 'no value is allowed here');
      return;
    }
    if (!isObject(schema)) {
      this.fail(path, 'the schema is not an object or a boolean');
      return;
    }
    if (depth > MAX_DEPTH) {
      this.fail(path, 'the schema refers to itself without end');
      return;
    }

    for (const keyword of Object.keys(schema)) {
      if (!ASSERTIONS.has(keyword) && !ANNOTATIONS.has(keyword)) {
        this.fail(path, `the schema keyword "${keyword}" is not supported`);
      }
    }

    const ref = schema.$ref;
    if (ref !== undefined) {
      const target = typeof ref === 'string' ? resolvePointer(this.root, ref) : undefined;
      if (target === undefined)
        this.fail(path, `the schema reference ${JSON.stringify(ref)} cannot be resolved`);
      else this.apply(target, value, path, depth + 1);
    }

    this.checkType(schema, value, path);
    if (schema.const !== undefined && !deepEqual(schema.const, value)) {
      this.fail(path, `must be ${JSON.stringify(schema.const)}`);
    }
    if (schema.enum !== undefined) {
      const options = Array.isArray(schema.enum) ? schema.enum : [];
      if (!options.some((option) => deepEqual(option, value))) {
        this.fail(path, `must be one of ${JSON.stringify(options)}`);
      }
    }
    if (typeof value === 'string') this.checkString(schema, value, path);
    if (typeof value === 'number') this.checkNumber(schema, value, path);
    if (Array.isArray(value)) this.checkArray(schema, value, path, depth);
    if (isObject(value)) this.checkObject(schema, value, path, depth);
    this.checkCombinators(schema, value, path, depth);
  }

  private checkType(schema: JsonObject, value: JsonValue, path: string): void {
    const { type } = schema;
    if (type === undefined) return;
    const types = Array.isArray(type) ? type : [type];
    const names = types.filter((name): name is string => typeof name === 'string' && TYPES.has(name));
    if (names.length !== types.length || names.length === 0) {
      this.fail(path, `the schema has an invalid "type": ${JSON.stringify(type)}`);
      return;
    }
    if (!names.some((name) => matchesType(value, name))) {
      this.fail(path, `must be of type ${names.join(' or ')}, not ${typeOf(value)}`);
    }
  }

  private checkString(schema: JsonObject, value: string, path: string): void {
    // Length is counted in code points, as the specification says, so an emoji counts once.
    const length = [...value].length;
    if (typeof schema.minLength === 'number' && length < schema.minLength) {
      this.fail(path, `must have at least ${schema.minLength} character(s)`);
    }
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) {
      this.fail(path, `must have at most ${schema.maxLength} character(s)`);
    }
    if (schema.pattern !== undefined) {
      let pattern: RegExp | undefined;
      try {
        pattern = typeof schema.pattern === 'string' ? new RegExp(schema.pattern, 'u') : undefined;
      } catch {
        pattern = undefined;
      }
      if (pattern === undefined) this.fail(path, 'the schema has an invalid "pattern"');
      else if (!pattern.test(value)) this.fail(path, `must match ${schema.pattern}`);
    }
  }

  private checkNumber(schema: JsonObject, value: number, path: string): void {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      this.fail(path, `must be at least ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      this.fail(path, `must be at most ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      this.fail(path, `must be more than ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      this.fail(path, `must be less than ${schema.exclusiveMaximum}`);
    }
  }

  private checkArray(schema: JsonObject, value: readonly JsonValue[], path: string, depth: number): void {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      this.fail(path, `must have at least ${schema.minItems} element(s)`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      this.fail(path, `must have at most ${schema.maxItems} element(s)`);
    }
    if (schema.items !== undefined) {
      value.forEach((element, index) => {
        this.apply(schema.items, element, `${path}/${index}`, depth + 1);
      });
    }
    if (schema.contains !== undefined) {
      const found = value.some((element, index) =>
        this.passes(schema.contains, element, `${path}/${index}`, depth + 1),
      );
      if (!found) this.fail(path, 'must contain at least one element that matches "contains"');
    }
  }

  private checkObject(schema: JsonObject, value: JsonObject, path: string, depth: number): void {
    const properties = isObject(schema.properties) ? schema.properties : {};
    if (schema.required !== undefined) {
      const required = Array.isArray(schema.required) ? schema.required : [];
      for (const name of required) {
        if (typeof name === 'string' && !Object.hasOwn(value, name)) {
          this.fail(`${path}/${name}`, 'is required');
        }
      }
    }
    for (const key of Object.keys(value)) {
      const member = value[key];
      if (member === undefined) continue;
      if (Object.hasOwn(properties, key)) {
        this.apply(properties[key], member, `${path}/${key}`, depth + 1);
      } else if (schema.additionalProperties === false) {
        this.fail(`${path}/${key}`, 'is not an allowed property');
      } else if (schema.additionalProperties !== undefined) {
        this.apply(schema.additionalProperties, member, `${path}/${key}`, depth + 1);
      }
    }
  }

  private checkCombinators(schema: JsonObject, value: JsonValue, path: string, depth: number): void {
    const list = (keyword: 'allOf' | 'anyOf' | 'oneOf'): readonly JsonValue[] | undefined => {
      const branches = schema[keyword];
      if (branches === undefined) return undefined;
      if (Array.isArray(branches) && branches.length > 0) return branches;
      this.fail(path, `the schema keyword "${keyword}" must be a non-empty list`);
      return undefined;
    };
    for (const branch of list('allOf') ?? []) this.apply(branch, value, path, depth + 1);
    const anyOf = list('anyOf');
    if (anyOf !== undefined && !anyOf.some((branch) => this.passes(branch, value, path, depth + 1))) {
      this.fail(path, 'must match at least one of the alternatives in "anyOf"');
    }
    const oneOf = list('oneOf');
    if (oneOf !== undefined) {
      const matches = oneOf.filter((branch) => this.passes(branch, value, path, depth + 1)).length;
      if (matches !== 1)
        this.fail(path, `must match exactly one alternative in "oneOf", but matches ${matches}`);
    }
    if (schema.not !== undefined && this.passes(schema.not, value, path, depth + 1)) {
      this.fail(path, 'must not match the schema in "not"');
    }
    if (schema.if !== undefined) {
      const branch = this.passes(schema.if, value, path, depth + 1) ? schema.then : schema.else;
      if (branch !== undefined) this.apply(branch, value, path, depth + 1);
    }
  }
}

/** Validates a value against a schema. An unsupported keyword in the schema makes every value invalid. */
export function validateJsonSchema(schema: JsonSchema, value: JsonValue): SchemaValidation {
  const validation = new Validation(schema);
  return validation.check(schema, value, '', 0)
    ? { valid: true }
    : { valid: false, errors: validation.errors };
}

function walkSchema(
  root: JsonSchema,
  node: JsonValue | undefined,
  pointer: string,
  into: SchemaViolation[],
): void {
  if (!isObject(node)) return;
  for (const keyword of Object.keys(node)) {
    const member = node[keyword];
    const at = `${pointer}/${keyword}`;
    if (!ASSERTIONS.has(keyword) && !ANNOTATIONS.has(keyword)) {
      into.push({ path: at, message: `the schema keyword "${keyword}" is not supported` });
    } else if (keyword === 'properties' || keyword === '$defs' || keyword === 'definitions') {
      // The keys of these are names chosen by the author, not keywords.
      if (isObject(member)) {
        for (const name of Object.keys(member)) walkSchema(root, member[name], `${at}/${name}`, into);
      }
    } else if (keyword === 'allOf' || keyword === 'anyOf' || keyword === 'oneOf') {
      if (Array.isArray(member)) {
        for (const [index, branch] of member.entries()) walkSchema(root, branch, `${at}/${index}`, into);
      }
    } else if (
      keyword === 'items' ||
      keyword === 'contains' ||
      keyword === 'additionalProperties' ||
      keyword === 'not' ||
      keyword === 'if' ||
      keyword === 'then' ||
      keyword === 'else'
    ) {
      walkSchema(root, member, at, into);
    } else if (keyword === '$ref') {
      if (typeof member !== 'string' || !member.startsWith('#')) {
        into.push({ path: at, message: 'only a reference inside the same document ("#/...") is supported' });
      } else if (resolvePointer(root, member) === undefined) {
        into.push({ path: at, message: `the reference ${member} points at nothing in the schema` });
      }
    }
  }
}

/**
 * Finds what this validator cannot enforce in a schema: unknown keywords, references to other documents and
 * references that point at nothing.
 * The compiler reports each as an issue, so an unsupported schema never reaches a run.
 */
export function checkSchemaSupported(schema: JsonSchema): readonly SchemaViolation[] {
  const problems: SchemaViolation[] = [];
  walkSchema(schema, schema, '', problems);
  return problems;
}
